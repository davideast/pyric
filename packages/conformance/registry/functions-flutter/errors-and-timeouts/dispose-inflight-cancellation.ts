import { LIVE_HOST_ERRORS_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 30,
  api: 'FirebaseFunctions.dispose() in-flight callable cancellation',
  behavior: 'Cancels in-flight HttpsCallable.call() Futures and rejects subsequent invocations on a disposed instance with FirebaseFunctionsException(code: "cancelled").',
  featureKeys: ['FirebaseFunctions.dispose'],
  status: 'conforms',
  evidence: 'Verified in `packages/flutter-client/test/functions/functions_callable_unit_test.dart`, `packages/flutter-client/test/functions/functions_errors_and_timeouts_unit_test.dart`, and `packages/flutter-client/test/live_host/functions_timeouts_and_dispose_live_host_test.dart` (memoized `dispose()` cancelling concurrent live v2, v1, `withTimeout` clone, and URL `call()` Futures and `registerWith()`-evicted cached instances while preserving already-completed Futures and standalone siblings; cancelling in-flight calls and aborting only the disposed instance\'s pre-header, mid-body, SSE pre-header, SSE mid-stream, and stalled non-2xx SSE error-body sockets on a shared `DartIoFunctionsHttpTransport` and on unowned `HttpClient` close; immediate `cancelled` rejection during pending Auth or limited-use App Check token lookup without minting App Check tokens, leaking late provider errors, or dispatching HTTP; winning same-turn response completion races; no unhandled async error after synchronous `UnsupportedError` on `postJson`; detachable zone-preserving cancellation listeners; and rejecting every subsequent `call()`, direct invocation, `withTimeout` clone, URL/URI handle, invalid-name or invalid-payload call, `stream()`, and `useFunctionsEmulator()` with `cancelled` before token lookup or HTTP dispatch).',
  tests: [
    'packages/flutter-client/test/functions/functions_callable_unit_test.dart',
    'packages/flutter-client/test/functions/functions_errors_and_timeouts_unit_test.dart',
    'packages/flutter-client/test/live_host/functions_timeouts_and_dispose_live_host_test.dart',
    LIVE_HOST_ERRORS_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_ERRORS_CONFORMANCE_TEST],
});
