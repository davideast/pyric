import {
  LIVE_HOST_CONFORMANCE_TEST,
  LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 10,
  api: 'FirebaseFunctions.getHttpsCallable(name, options?) / HttpsCallableReference.call(data?) / HttpsCallableResult.data',
  behavior: 'Invokes v2 onCall and v1 https.onCall endpoints via {"data": ...} JSON POST and unwraps either result or data response envelopes into HttpsCallableResult.',
  featureKeys: ['getHttpsCallable', 'HttpsCallableReference', 'HttpsCallableResult'],
  status: 'conforms',
  evidence: 'Verified in `packages/kt-client/src/test/kotlin/dev/pyric/functions/FirebaseFunctionsTest.kt`, `packages/kt-client/src/test/kotlin/dev/pyric/functions/FunctionsSerializationTest.kt`, `packages/kt-client/src/test/kotlin/dev/pyric/e2e/FunctionsLiveHostConformanceTest.kt`, and `packages/kt-client/src/test/kotlin/dev/pyric/e2e/FunctionsLiveHostInvocationAndInt64Test.kt` (real v2, v1, grouped, underscore, and regional `onCall` via `POST` `application/json; charset=utf-8` with sole top-level `data` key and exact UTF-8 `Content-Length`, `call()`, `call(null)`, and `call(data)` across JSON scalars, control characters, multi-byte UTF-8, and nested containers, `HttpsCallableOptions` via Builder and Kotlin DSL, `HttpsCallableResult` public `data` field and `getData()`, `result` and `data` envelopes including `data` precedence over `result` and `data: null`, gzip decompression, missing/non-object/malformed/trailing-token/empty/204 `Code.INTERNAL` errors, bridge-derived origin and repeated trailing-slash stripping, and pre-flight `IllegalArgumentException` on empty, dot-segment, query, fragment, backslash, and ASCII control-character names).',
  tests: [
    'packages/kt-client/src/test/kotlin/dev/pyric/functions/FirebaseFunctionsTest.kt',
    'packages/kt-client/src/test/kotlin/dev/pyric/functions/FunctionsSerializationTest.kt',
    'packages/kt-client/src/test/kotlin/dev/pyric/e2e/FunctionsLiveHostConformanceTest.kt',
    'packages/kt-client/src/test/kotlin/dev/pyric/e2e/FunctionsLiveHostInvocationAndInt64Test.kt',
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST,
  ],
});
