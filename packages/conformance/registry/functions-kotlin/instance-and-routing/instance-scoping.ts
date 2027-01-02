import {
  LIVE_HOST_CONFORMANCE_TEST,
  LIVE_HOST_ROUTING_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 10,
  api: 'FirebaseFunctions.getInstance(...) / Firebase.functions(...)',
  behavior: 'Caches FirebaseFunctions singletons keyed by (app.name, regionOrCustomDomain), defaulting to us-central1, and parses HTTP(S) strings into customDomain.',
  featureKeys: ['FirebaseFunctions.getInstance', 'Firebase.functions'],
  status: 'conforms',
  evidence: 'Verified in `packages/kt-client/src/test/kotlin/dev/pyric/functions/FirebaseFunctionsTest.kt`, `packages/kt-client/src/test/kotlin/dev/pyric/functions/FunctionsRoutingTest.kt`, `packages/kt-client/src/test/kotlin/dev/pyric/functions/FunctionsInstanceScopingTest.kt`, `packages/kt-client/src/test/kotlin/dev/pyric/e2e/FunctionsLiveHostConformanceTest.kt`, and `packages/kt-client/src/test/kotlin/dev/pyric/e2e/FunctionsLiveHostInstanceAndEmulatorTest.kt` (all four `@JvmStatic` `getInstance` and `Firebase.functions` KTX overloads share a synchronized singleton cache keyed by `(app.name, region, customDomain)` with blank/trimmed regions defaulting to `us-central1`, no `::` delimiter collisions, and normalized HTTP(S) `customDomain` parsing stripping `userInfo`, query, fragment, and trailing slashes and lowercasing scheme and host; rejects deleted apps with `IllegalStateException`, evicts and disposes on `dispose()`, `app.delete()`, app replacement, and `clearInstancesForTest()` without `dispose()` evicting unrelated cached singletons or terminating the shared bridge, and fails post-dispose and in-flight calls and streams with `Code.CANCELLED`; derives origins from `ws`/`wss`/`http`/`https` and IPv6 shared bridges ahead of `pyric.functions.url` and `pyric.bridge.url`; routes loopback and same-origin `customDomain` Hosting rewrites across root, path-prefixed, multi-segment, regex, regional, `localhost`, and compressed/expanded IPv6 `::1` with `HttpsError` and SSE streaming, plus default-port and IPv6 same-origin equivalence; refuses off-machine or invalid `customDomain` with `Code.UNAVAILABLE` and `region`/`projectId` traversal with `IllegalArgumentException` before token lookup; and isolates `projectId`, Auth, and App Check across apps and `[DEFAULT]` rotation).',
  tests: [
    'packages/kt-client/src/test/kotlin/dev/pyric/functions/FirebaseFunctionsTest.kt',
    'packages/kt-client/src/test/kotlin/dev/pyric/functions/FunctionsRoutingTest.kt',
    'packages/kt-client/src/test/kotlin/dev/pyric/functions/FunctionsInstanceScopingTest.kt',
    'packages/kt-client/src/test/kotlin/dev/pyric/e2e/FunctionsLiveHostConformanceTest.kt',
    'packages/kt-client/src/test/kotlin/dev/pyric/e2e/FunctionsLiveHostInstanceAndEmulatorTest.kt',
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_ROUTING_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_ROUTING_CONFORMANCE_TEST,
  ],
});
