import {
  LIVE_HOST_CONFORMANCE_TEST,
  LIVE_HOST_ERRORS_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 20,
  api: 'HttpsCallableOptions(timeout:) / HttpsCallable.withTimeout(duration)',
  behavior: 'Defaults callable deadlines to 70 seconds, clones per-call overrides via withTimeout, and rejects slow calls with FirebaseFunctionsException(code: "deadline-exceeded").',
  featureKeys: ['HttpsCallable.withTimeout', 'defaultCallableTimeout', 'deadline-exceeded'],
  status: 'conforms',
  evidence: 'Verified in `packages/flutter-client/test/functions/functions_callable_unit_test.dart`, `packages/flutter-client/test/functions/functions_errors_and_timeouts_unit_test.dart`, `packages/flutter-client/test/live_host/functions_live_host_test.dart`, and `packages/flutter-client/test/live_host/functions_timeouts_and_dispose_live_host_test.dart` (exact 70-second `defaultCallableTimeout` deadline and fallback for zero and negative durations with timer cleanup on completion, timeout, and dispose; non-mutating `withTimeout` cloning preserving `limitedUseAppCheckToken`/`limitedUseAppCheckTokens` across chained clones against `consumeAppCheckToken: true`, region, URL routing, and dynamic `useFunctionsEmulator`; `deadline-exceeded` rejection and live socket abort propagated through the Node.js Functions HTTP gateway for both pre-header and stalled mid-body plain, gzip, and fixed-length responses while concurrent sibling and subsequent calls succeed; `stream()` left unbounded by `options.timeout`; and server-side `timeoutSeconds: 1` gateway HTTP 504 mapped to `deadline-exceeded`).',
  tests: [
    'packages/flutter-client/test/functions/functions_callable_unit_test.dart',
    'packages/flutter-client/test/functions/functions_errors_and_timeouts_unit_test.dart',
    'packages/flutter-client/test/live_host/functions_live_host_test.dart',
    'packages/flutter-client/test/live_host/functions_timeouts_and_dispose_live_host_test.dart',
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_ERRORS_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_ERRORS_CONFORMANCE_TEST,
  ],
});
