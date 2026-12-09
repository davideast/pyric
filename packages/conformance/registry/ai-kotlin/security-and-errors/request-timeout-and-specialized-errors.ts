import { LIVE_HOST_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 30,
  api: "RequestOptions(timeoutInMillis) / RequestTimeoutException / UnsupportedUserLocationException / APINotConfiguredException / ServiceDisabledException",
  behavior: "Enforces RequestOptions.timeoutInMillis deadlines with RequestTimeoutException and maps location, unconfigured-API, and disabled-service wire errors to specialized FirebaseAIException subclasses.",
  featureKeys: ["RequestOptions", "RequestTimeoutException", "UnsupportedUserLocationException", "APINotConfiguredException", "ServiceDisabledException"],
  status: "conforms",
  evidence: "Verified in `packages/kt-client/src/test/kotlin/dev/pyric/ai/GenerativeModelExceptionsAndAppCheckTest.kt` (wireErrorsTimeoutAndCancellationMapToExactFirebaseAiExceptionHierarchy) and `packages/kt-client/src/test/kotlin/dev/pyric/e2e/AiLiveHostErrorsAndTimeoutsConformanceTest.kt` (enforcesRequestOptionsTimeoutInMillisAndWireDeadlinesOverLiveHost, mapsLocationUnconfiguredApiAndDisabledServiceWireErrorsAcrossUnaryAndStream).",
  tests: [
    "packages/kt-client/src/test/kotlin/dev/pyric/ai/GenerativeModelExceptionsAndAppCheckTest.kt",
    "packages/kt-client/src/test/kotlin/dev/pyric/e2e/AiLiveHostErrorsAndTimeoutsConformanceTest.kt",
    LIVE_HOST_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_CONFORMANCE_TEST],
});
