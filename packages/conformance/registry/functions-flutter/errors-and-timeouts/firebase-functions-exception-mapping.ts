import {
  LIVE_HOST_CONFORMANCE_TEST,
  LIVE_HOST_ERRORS_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 10,
  api: 'FirebaseFunctionsException / errorForCallableResponse() / codeForHttpStatus()',
  behavior: 'Maps all 17 canonical gRPC status codes and HTTP fallback statuses into FirebaseFunctionsException(plugin: "firebase_functions") with decoded details, mapping unhandled throws to "internal" and HTTP 404 to "not-found".',
  featureKeys: ['FirebaseFunctionsException', 'errorForCallableResponse', 'codeForHttpStatus'],
  status: 'conforms',
  evidence: 'Verified in `packages/flutter-client/test/functions/functions_serializer_and_url_test.dart`, `packages/flutter-client/test/functions/functions_errors_and_timeouts_unit_test.dart`, `packages/flutter-client/test/live_host/functions_live_host_test.dart`, and `packages/flutter-client/test/live_host/functions_errors_live_host_test.dart` (all 17 canonical gRPC status codes across real v2 and v1 `onCall` including `OK` returning `null` from `errorForCallableResponse`, succeeding on HTTP 200 with `result`, rejecting with `internal` when `data`/`result` is missing, and refusing to mask non-2xx HTTP statuses; `plugin: "firebase_functions"`, non-nullable `code`, `FirebaseException` inheritance, and `toString()` with optional `stackTrace`; omitted, primitive, list, nested, `{"@type": null}`, and 64-bit `Int64Value`/`UInt64Value` details including mid-stream SSE errors, plus invalid details and overflowing `1e309` mapped to `internal`; sync, async, non-Error, and unknown-code unhandled throws mapped to `internal` with message `INTERNAL` and no leaked message; unknown/lowercase/empty/prototype-key `error.status` mapped to `internal`; HTTP fallback statuses across 0, 2xx, 3xx, 4xx including 499, and 5xx including gateway plain-text 404, reloading 503, dropped-socket 502, connection-refused status 0, HTTP 303 without following redirects, invalid UTF-8, gzip, and preserving HTTP status on corrupt gzip or truncated bodies; and preserving explicit `error.message` on HTTP 404 including `"not-found"` and overridden statuses while skipping empty `url`).',
  tests: [
    'packages/flutter-client/test/functions/functions_serializer_and_url_test.dart',
    'packages/flutter-client/test/functions/functions_errors_and_timeouts_unit_test.dart',
    'packages/flutter-client/test/live_host/functions_live_host_test.dart',
    'packages/flutter-client/test/live_host/functions_errors_live_host_test.dart',
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_ERRORS_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_ERRORS_CONFORMANCE_TEST,
  ],
});
