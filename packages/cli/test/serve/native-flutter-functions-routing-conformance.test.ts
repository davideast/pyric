/**
 * Live-host conformance harness for the Flutter client SDK's
 * `functions-flutter` Instance Scoping, Emulator & URL Routing slice.
 *
 * Boots isolated `HostedRuntime`, WebSocket bridge, and real
 * `createFunctionsHttpGateway` + `hostingRewrites` +
 * `createFunctionsGuardPolicy` + `spawnFunctionsChild` instances running
 * `firebase-functions` (including a separate loopback Hosting listener, optional
 * IPv6 loopback listener, and a second isolated host/project), exercises the
 * wire contract directly, and runs the Flutter live-host suites with `--machine`.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { functionsChildrenOf, killFunctionsChildren } from '../functions-http/children.js';
import {
  detectFlutterBinary,
  shouldSkipLiveFlutterRun,
  summarizeFlutterMachineOutput,
} from './native-flutter-crashlytics-live-host-fixture.js';
import {
  ROUTING_PROJECT_ID,
  ROUTING_SECONDARY_PROJECT_ID,
  runFlutterRoutingMachineTest,
  startRoutingFunctionsHost,
} from './native-flutter-functions-routing-fixture.js';

const DETECTED_FLUTTER = detectFlutterBinary();
const SKIPS_FLUTTER_SUBPROCESS = shouldSkipLiveFlutterRun(
  DETECTED_FLUTTER,
  process.env,
);

const LIVE_HOST_SUITES = [
  'test/live_host/functions_instance_and_emulator_live_host_test.dart',
  'test/live_host/functions_cloud_run_and_custom_domain_live_host_test.dart',
] as const;

const EXPECTED_MARKERS = [
  'PYRIC_FLUTTER_FUNCTIONS_INSTANCE_SCOPING_VERIFIED=1',
  'PYRIC_FLUTTER_FUNCTIONS_DELEGATE_WIRING_VERIFIED=1',
  'PYRIC_FLUTTER_FUNCTIONS_EMULATOR_VERIFIED=1',
  'PYRIC_FLUTTER_FUNCTIONS_CLOUD_RUN_VERIFIED=1',
  'PYRIC_FLUTTER_FUNCTIONS_CUSTOM_DOMAIN_VERIFIED=1',
] as const;

interface EchoResult {
  readonly result: {
    readonly hostLabel: string;
    readonly exportName: string;
    readonly region: string;
    readonly data: unknown;
    readonly rawRequest: {
      readonly url: string | null;
      readonly host: string | null;
      readonly xForwardedHost: string | null;
      readonly xOriginalUrl: string | null;
      readonly cookie: string | null;
    } | null;
  };
}

async function postJson(
  url: string,
  data: unknown,
  extraHeaders?: Record<string, string>,
): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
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

describe('Flutter pyric_functions instance scoping, emulator, and routing live-host conformance', () => {
  test(
    'serves Cloud Run ?__pyric_run_service=1 slugs, Hosting rewrites, guard policy, IPv6, and secondary host isolation',
    async () => {
      const primary = await startRoutingFunctionsHost({
        projectId: ROUTING_PROJECT_ID,
        hostLabel: 'primary',
        enableHostingListener: true,
        enableIpv6: true,
      });
      const secondary = await startRoutingFunctionsHost({
        projectId: ROUTING_SECONDARY_PROJECT_ID,
        hostLabel: 'secondary',
        extraProjectIds: [ROUTING_PROJECT_ID],
      });
      try {
        expect(primary.hostingOrigin).not.toBeNull();
        const hostingOrigin = primary.hostingOrigin!;

        // Cloud Run slug resolution strips ?__pyric_run_service=1 before forwarding.
        const slugCases: ReadonlyArray<readonly [string, string, string]> = [
          ['us-central1', 'itemsechov2', 'itemsEchoV2'],
          ['us-central1', 'items-underscore-v2', 'items_underscore_v2'],
          ['us-central1', 'items-echo', 'items-echo'],
          ['europe-west1', 'regionalitemsv2', 'regionalItemsV2'],
          ['asia-northeast1', 'multiregionitemsv2', 'multiRegionItemsV2'],
        ];
        for (const [region, slug, expectedExport] of slugCases) {
          const res = await postJson(
            `${primary.baseOrigin}/${ROUTING_PROJECT_ID}/${region}/${slug}?__pyric_run_service=1`,
            { id: 'items/item-1' },
          );
          expect(res.status, `${region}/${slug}`).toBe(200);
          const body = (await res.json()) as EchoResult;
          expect(body.result.hostLabel).toBe('primary');
          expect(body.result.exportName).toBe(expectedExport);
          expect(body.result.rawRequest?.url).toBe('/');
          expect(body.result.rawRequest?.xOriginalUrl).toBeNull();
        }

        // The gateway rejects the `/-/` placeholder, wrong region, and non-callable onRequest slugs.
        for (const badPath of [
          `/${ROUTING_PROJECT_ID}/-/itemsechov2?__pyric_run_service=1`,
          `/${ROUTING_PROJECT_ID}/us-central1/regionalitemsv2?__pyric_run_service=1`,
          `/${ROUTING_PROJECT_ID}/europe-west1/itemsechov2?__pyric_run_service=1`,
          `/${ROUTING_PROJECT_ID}/us-central1/itemsrawhttp?__pyric_run_service=1`,
          `/${ROUTING_SECONDARY_PROJECT_ID}/us-central1/itemsEchoV2`,
        ]) {
          const res = await postJson(`${primary.baseOrigin}${badPath}`, null);
          expect(res.status, badPath).toBe(404);
        }

        // Ambiguous lowercased run.app slug routes to the first export and warns once.
        for (let i = 0; i < 2; i += 1) {
          const res = await postJson(
            `${primary.baseOrigin}/${ROUTING_PROJECT_ID}/us-central1/echoitem?__pyric_run_service=1`,
            { seq: i },
          );
          expect(res.status).toBe(200);
          const body = (await res.json()) as EchoResult;
          expect(body.result.exportName).toBe('echoItem');
        }
        const runWarnings = primary.warnings.filter((msg) =>
          msg.includes("run.app service 'echoitem' matches multiple onCall exports (echoItem, EchoItem)"),
        );
        expect(runWarnings).toHaveLength(1);

        // Hosting rewrites on primary and separate loopback Hosting listener.
        const rewriteCases: ReadonlyArray<readonly [string, string, string]> = [
          [primary.baseOrigin, '/itemsEchoAlias', 'itemsEchoV2'],
          [hostingOrigin, '/api/itemsEcho', 'itemsEchoV2'],
          [hostingOrigin, '/api/euItems', 'regionalItemsV2'],
          [hostingOrigin, '/api/euLegacy', 'regionalItemsV2'],
          [hostingOrigin, '/api/multiAsia', 'multiRegionItemsV2'],
          [hostingOrigin, '/rx/items', 'itemsEchoV2'],
        ];
        for (const [origin, path, expectedExport] of rewriteCases) {
          const res = await postJson(`${origin}${path}`, { doc: 'docs/doc-1' }, {
            cookie: 'other=drop; __session=keep-1; extra=drop',
          });
          expect(res.status, `${origin}${path}`).toBe(200);
          const body = (await res.json()) as EchoResult;
          expect(body.result.exportName).toBe(expectedExport);
          expect(body.result.rawRequest?.url).toBe(path);
          expect(body.result.rawRequest?.xOriginalUrl).toBe(path);
          expect(body.result.rawRequest?.xForwardedHost).toBe(new URL(origin).host);
          expect(body.result.rawRequest?.cookie).toBe('__session=keep-1');
        }

        const rewriteGet = await fetch(`${hostingOrigin}/api/itemsEcho`);
        expect(rewriteGet.status).toBe(400);

        const rewriteThrow = await postJson(`${hostingOrigin}/api/itemsEcho`, {
          mode: 'throw',
          code: 'failed-precondition',
          message: 'item locked',
          details: { id: 'items/item-1' },
        });
        expect(rewriteThrow.status).toBe(400);
        expect(await rewriteThrow.json()).toEqual({
          error: {
            status: 'FAILED_PRECONDITION',
            message: 'item locked',
            details: { id: 'items/item-1' },
          },
        });

        for (const blockedRewrite of [
          '/api/euWrongRegion',
          '/api/multiAmbiguous',
          '/api/multiAmbiguous',
          '/api/staticShadow',
          '/api/shadowed',
          '/api/missingFn',
        ]) {
          const res = await postJson(`${hostingOrigin}${blockedRewrite}`, null);
          expect(res.status, blockedRewrite).toBe(404);
        }
        const multiWarnings = primary.warnings.filter((msg) =>
          msg.includes('More than one backend found for function name: multiRegionItemsV2'),
        );
        expect(multiWarnings).toHaveLength(1);

        // Request guard rejects a disallowed Host header on loopback.
        const foreignHost = await postJson(
          `${primary.baseOrigin}/${ROUTING_PROJECT_ID}/us-central1/itemsEchoV2`,
          null,
          { host: 'attacker.example.com' },
        );
        expect([401, 403]).toContain(foreignHost.status);

        // IPv6 loopback listener accepts both compressed and expanded loopback Host headers.
        if (primary.ipv6Origin !== null) {
          const ipv6Port = new URL(primary.ipv6Origin).port;
          const v6Res = await postJson(
            `${primary.ipv6Origin}/${ROUTING_PROJECT_ID}/us-central1/itemsEchoV2`,
            { via: 'ipv6' },
          );
          expect(v6Res.status).toBe(200);
          const v6Expanded = await postJson(
            `${primary.ipv6Origin}/api/itemsEcho`,
            { via: 'ipv6-expanded' },
            { host: `[0:0:0:0:0:0:0:1]:${ipv6Port}` },
          );
          expect(v6Expanded.status).toBe(200);
          const v6Body = (await v6Expanded.json()) as EchoResult;
          expect(v6Body.result.rawRequest?.xOriginalUrl).toBe('/api/itemsEcho');
        }

        // Secondary host serves both its own projectId and the shared projectId for emulator switching.
        for (const proj of [ROUTING_SECONDARY_PROJECT_ID, ROUTING_PROJECT_ID]) {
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

  test.skipIf(SKIPS_FLUTTER_SUBPROCESS)(
    'runs Flutter instance scoping, emulator, Cloud Run, and customDomain suites against live hosts',
    async () => {
      if (DETECTED_FLUTTER === null) {
        throw new Error('PYRIC_REQUIRE_FLUTTER_LIVE=1 is set, but `flutter` was not found.');
      }
      const primary = await startRoutingFunctionsHost({
        projectId: ROUTING_PROJECT_ID,
        hostLabel: 'primary',
        enableHostingListener: true,
        enableIpv6: true,
      });
      const secondary = await startRoutingFunctionsHost({
        projectId: ROUTING_SECONDARY_PROJECT_ID,
        hostLabel: 'secondary',
        extraProjectIds: [ROUTING_PROJECT_ID],
      });
      try {
        expect(primary.hostingOrigin).not.toBeNull();
        const { exitCode, stdout, stderr } = await runFlutterRoutingMachineTest(
          DETECTED_FLUTTER,
          {
            primaryUrl: primary.baseOrigin,
            primaryBridgeUrl: primary.bridgeUrl,
            hostingUrl: primary.hostingOrigin!,
            ipv6Url: primary.ipv6Origin,
            ipv6BridgeUrl: primary.ipv6BridgeUrl,
            secondaryUrl: secondary.baseOrigin,
            secondaryBridgeUrl: secondary.bridgeUrl,
          },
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

        const allRequests = [...primary.observedRequests, ...secondary.observedRequests];
        for (const req of allRequests) {
          expect(req.method, req.rawUrl).toBe('POST');
          expect(req.pathname.includes('/-/'), req.rawUrl).toBe(false);
          expect(req.pathname.includes('neverCalledSentinel'), req.rawUrl).toBe(false);
          expect(req.pathname.includes('nevercalledsentinel'), req.rawUrl).toBe(false);
          expect(req.hostHeader?.includes('10.0.2.2') ?? false, req.rawUrl).toBe(false);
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
          `/${ROUTING_PROJECT_ID}/us-central1/itemsechov2?__pyric_run_service=1`,
          `/${ROUTING_PROJECT_ID}/us-central1/items-underscore-v2?__pyric_run_service=1`,
          `/${ROUTING_PROJECT_ID}/us-central1/items-echo?__pyric_run_service=1`,
          `/${ROUTING_PROJECT_ID}/us-central1/echoitem?__pyric_run_service=1`,
          `/${ROUTING_PROJECT_ID}/us-central1/itemsstreamv2?__pyric_run_service=1`,
          `/${ROUTING_PROJECT_ID}/us-central1/itemsenforcedv2?__pyric_run_service=1`,
          `/${ROUTING_PROJECT_ID}/europe-west1/regionalitemsv2?__pyric_run_service=1`,
          `/${ROUTING_PROJECT_ID}/asia-northeast1/multiregionitemsv2?__pyric_run_service=1`,
        ]) {
          expect(primaryRawUrls.has(expectedRunUrl), expectedRunUrl).toBe(true);
        }

        const hostingRequests = primary.observedRequests.filter(
          (req) => req.listener === 'hosting',
        );
        const hostingPaths = new Set(hostingRequests.map((req) => req.pathname));
        for (const expectedPath of [
          '/api/itemsEcho',
          '/api/euItems',
          '/api/euLegacy',
          '/api/multiAsia',
          '/api/multiAmbiguous',
          '/api/euWrongRegion',
          '/api/missingFn',
          '/api/staticShadow',
          '/api/shadowed',
          '/api/itemsStream',
          '/api/itemsEnforced',
          '/rx/items',
        ]) {
          expect(hostingPaths.has(expectedPath), expectedPath).toBe(true);
        }

        if (primary.ipv6Origin !== null) {
          const ipv6Port = new URL(primary.ipv6Origin).port;
          const ipv6Requests = primary.observedRequests.filter(
            (req) => req.listener === 'ipv6',
          );
          expect(ipv6Requests.length).toBeGreaterThanOrEqual(5);
          expect(
            ipv6Requests.some((req) => req.hostHeader === `[::1]:${ipv6Port}`),
          ).toBe(true);
        }

        const secondaryPaths = new Set(secondary.observedRequests.map((req) => req.rawUrl));
        expect(
          secondaryPaths.has(`/${ROUTING_PROJECT_ID}/us-central1/itemsEchoV2`),
        ).toBe(true);
        expect(
          secondaryPaths.has(`/${ROUTING_SECONDARY_PROJECT_ID}/us-central1/itemsEchoV2`),
        ).toBe(true);
        expect(
          secondaryPaths.has(
            `/${ROUTING_PROJECT_ID}/us-central1/itemsechov2?__pyric_run_service=1`,
          ),
        ).toBe(true);

        // Verify zero cross-app Auth/App Check headers on tagged isolation probes.
        const findByTag = (tag: string) =>
          primary.observedRequests.find((req) => req.rawBody.includes(`"tag":"${tag}"`));
        for (const unauthedTag of [
          'secondary-no-bleed-registered',
          'secondary-no-bleed-global',
          'default-no-bleed-from-secondary-global',
          'rotated-default-no-bleed',
        ]) {
          const req = findByTag(unauthedTag);
          expect(req, unauthedTag).toBeDefined();
          expect(req!.hasAuthBearer, unauthedTag).toBe(false);
        }
        expect(findByTag('secondary-no-bleed-registered')?.hasAppCheck).toBe(false);
        expect(findByTag('default-registered-delegates')?.hasAuthBearer).toBe(true);
        expect(findByTag('default-registered-delegates')?.hasAppCheck).toBe(true);
        expect(findByTag('tertiary-sibling-appcheck')?.hasAuthBearer).toBe(false);
        expect(findByTag('tertiary-sibling-appcheck')?.hasAppCheck).toBe(true);

        // Only the two intentional itemsConsumeV2 calls may mint limited-use App Check tokens.
        const limitedUseMints = primary.observedBridgeOps.filter(
          (op) => op === 'appCheck.getLimitedUseToken',
        );
        expect(limitedUseMints).toHaveLength(2);

        expect(
          primary.warnings.filter((msg) =>
            msg.includes("run.app service 'echoitem' matches multiple onCall exports"),
          ),
        ).toHaveLength(1);
        expect(
          primary.warnings.filter((msg) =>
            msg.includes('More than one backend found for function name: multiRegionItemsV2'),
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
