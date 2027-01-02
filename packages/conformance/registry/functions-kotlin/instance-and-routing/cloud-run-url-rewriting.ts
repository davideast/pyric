import { LIVE_HOST_ROUTING_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 40,
  api: 'FunctionsUrlResolver Cloud Run (*.a.run.app / *.run.app) URL rewriting',
  behavior: 'Rewrites legacy *.a.run.app and regional *.run.app callable URLs onto the local gateway with ?__pyric_run_service=1 service resolution.',
  featureKeys: ['__pyric_run_service'],
  status: 'conforms',
  evidence: 'Verified in `packages/kt-client/src/test/kotlin/dev/pyric/functions/FirebaseFunctionsTest.kt`, `packages/kt-client/src/test/kotlin/dev/pyric/functions/FunctionsRoutingTest.kt`, `packages/kt-client/src/test/kotlin/dev/pyric/functions/FunctionsInstanceScopingTest.kt`, and `packages/kt-client/src/test/kotlin/dev/pyric/e2e/FunctionsLiveHostCloudRunTest.kt` (legacy `*.a.run.app` rewritten with the instance `region` defaulting to `us-central1`, including on `customDomain` instances and blank `region`, and regional `*.run.app` rewritten with the URL region matching `^[a-z]+-[a-z]+\\d+$` and `?__pyric_run_service=1` stripped before forwarding to the child, covering camelCase, underscore, grouped, hyphenated, multi-region, uppercase, trailing-slash, dropped query/fragment, ambiguous-slug warn-once, wrong-region and non-callable `onRequest` `Code.NOT_FOUND`, Auth Bearer, standard and limited-use App Check via Kotlin DSL and `HttpsCallableOptions.Builder`, `HttpsError`, SSE streaming, trimmed `projectId`, sanitized `pyric.functions.url` stripping whitespace/`userInfo`/query/fragment/trailing slashes, `10.0.2.2` gateway preserved verbatim, and `useEmulator`/`useFunctionsEmulator` overrides across secondary and IPv6 hosts; pre-flight `Code.UNAVAILABLE` refusal on plain `http://`, non-root paths, malformed `*.run.app` hosts, invalid ports, empty or blank `projectId`, and missing or malformed gateways or `emulatorOrigin` without fallback, plus `IllegalArgumentException` on `projectId`/`region` traversal, before token lookup or HTTP dispatch).',
  tests: [
    'packages/kt-client/src/test/kotlin/dev/pyric/functions/FirebaseFunctionsTest.kt',
    'packages/kt-client/src/test/kotlin/dev/pyric/functions/FunctionsRoutingTest.kt',
    'packages/kt-client/src/test/kotlin/dev/pyric/functions/FunctionsInstanceScopingTest.kt',
    'packages/kt-client/src/test/kotlin/dev/pyric/e2e/FunctionsLiveHostCloudRunTest.kt',
    LIVE_HOST_ROUTING_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_ROUTING_CONFORMANCE_TEST],
});
