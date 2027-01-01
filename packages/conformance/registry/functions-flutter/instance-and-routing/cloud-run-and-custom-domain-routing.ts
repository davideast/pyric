import { LIVE_HOST_ROUTING_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 40,
  api: 'resolveUrlCallableTarget() / resolveNamedCallableTarget() Cloud Run & customDomain routing',
  behavior: 'Rewrites legacy *.a.run.app and regional *.run.app URLs onto the local gateway with ?__pyric_run_service=1 and routes loopback customDomain Hosting rewrites.',
  featureKeys: ['resolveUrlCallableTarget', 'resolveNamedCallableTarget'],
  status: 'conforms',
  evidence: 'Verified in `packages/flutter-client/test/functions/functions_serializer_and_url_test.dart`, `packages/flutter-client/test/functions/functions_url_routing_unit_test.dart`, and `packages/flutter-client/test/live_host/functions_cloud_run_and_custom_domain_live_host_test.dart` (legacy `*.a.run.app` rewritten with the configured `region` defaulting to `us-central1` and regional `*.run.app` rewritten with the URL region matching `^[a-z]+-[a-z]+\\d+$` and `?__pyric_run_service=1` stripped before forwarding to the child, covering camelCase, underscore, grouped, multi-region, uppercase, trailing-slash, ambiguous-slug warn-once, wrong-region and non-callable `onRequest` 404, Auth, standard and limited-use App Check, SSE streaming, `10.0.2.2` gateway rewriting, and emulator override; pre-flight `unavailable` refusal on plain `http://`, non-root paths, malformed `*.run.app` hosts, empty `projectId`, and missing or malformed gateways before token lookup or HTTP dispatch; loopback and same-origin `customDomain` Hosting rewrites across root, path-prefixed, multi-segment, regional object and string, regex, separate loopback port, `10.0.2.2` including matching `gatewayOrigin`, `localhost`, and compressed or expanded IPv6 loopback, with `x-forwarded-host`, `x-original-url`, `__session`-only cookie forwarding, `HttpsError`, SSE streaming, shadowed/static/wrong-region/ambiguous/missing 404s, stripping of `userInfo`/query/fragment, `unavailable` refusal on off-machine, non-HTTP(S), or malformed `customDomain`, and `ArgumentError` on `region`/`projectId` path traversal).',
  tests: [
    'packages/flutter-client/test/functions/functions_serializer_and_url_test.dart',
    'packages/flutter-client/test/functions/functions_url_routing_unit_test.dart',
    'packages/flutter-client/test/live_host/functions_cloud_run_and_custom_domain_live_host_test.dart',
    LIVE_HOST_ROUTING_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_ROUTING_CONFORMANCE_TEST],
});
