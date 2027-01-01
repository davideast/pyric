import {
  LIVE_HOST_CONFORMANCE_TEST,
  LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 10,
  api: 'FirebaseFunctions.httpsCallable(name, options:) / HttpsCallable.call<T>([parameters]) / HttpsCallableResult<T>',
  behavior: 'Invokes v2 onCall and v1 https.onCall endpoints via {"data": ...} JSON POST (supporting both callable.call() and direct callable(params) syntax) and unwraps result or data response envelopes.',
  featureKeys: ['FirebaseFunctions.httpsCallable', 'HttpsCallable', 'HttpsCallableResult'],
  status: 'conforms',
  evidence: 'Verified in `packages/flutter-client/test/functions/functions_callable_unit_test.dart`, `packages/flutter-client/test/functions/functions_serialization_unit_test.dart`, `packages/flutter-client/test/live_host/functions_live_host_test.dart`, and `packages/flutter-client/test/live_host/functions_invocation_and_int64_live_host_test.dart` (real v2, v1, grouped, underscore, and regional `onCall` via `POST` `application/json` with sole top-level `data` key and exact UTF-8 `Content-Length`, `call()`, `call<T>()`, and direct `callable()`/`callable<T>()` syntax across all JSON value kinds and typed-data lists, typed `HttpsCallableResult<T>` and `TypeError` on mismatch, `HttpsCallableOptions` `timeout` and `limitedUseAppCheckToken`/`limitedUseAppCheckTokens`, `result` and `data` envelopes including `data` precedence over `result` and `data: null`, gzip decompression, malformed/missing envelope `internal` errors, repeated trailing-slash stripping, and pre-flight `ArgumentError` on empty, dot-segment, query, fragment, and backslash names).',
  tests: [
    'packages/flutter-client/test/functions/functions_callable_unit_test.dart',
    'packages/flutter-client/test/functions/functions_serialization_unit_test.dart',
    'packages/flutter-client/test/live_host/functions_live_host_test.dart',
    'packages/flutter-client/test/live_host/functions_invocation_and_int64_live_host_test.dart',
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST,
  ],
});
