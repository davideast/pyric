import { LIVE_HOST_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

const FUNCTIONS_LIVE_HOST_TEST =
  'packages/cli/test/serve/native-kotlin-functions-conformance.test.ts';

export default row({
  order: 20,
  api: 'FirebaseAppCheck.getTokenForSharedRequest() placeholder fallback',
  behavior: 'Substitutes APP_CHECK_PLACEHOLDER_TOKEN when an installed AppCheckProvider fails during shared-service request interception so downstream services surface structured attestation errors.',
  featureKeys: ['APP_CHECK_PLACEHOLDER_TOKEN'],
  status: 'conforms',
  evidence: 'Verified in `packages/kt-client/src/test/kotlin/dev/pyric/appcheck/FirebaseAppCheckTest.kt`, `packages/kt-client/src/test/kotlin/dev/pyric/ai/GenerativeModelExceptionsAndAppCheckTest.kt`, `packages/kt-client/src/test/kotlin/dev/pyric/e2e/AppCheckLiveBridgeTest.kt` (substitutesPlaceholderTokenWhenProviderFailsAndSurfacesStructuredAttestationErrors), and `packages/kt-client/src/test/kotlin/dev/pyric/e2e/FunctionsLiveHostConformanceTest.kt`.',
  tests: [
    'packages/kt-client/src/test/kotlin/dev/pyric/appcheck/FirebaseAppCheckTest.kt',
    'packages/kt-client/src/test/kotlin/dev/pyric/ai/GenerativeModelExceptionsAndAppCheckTest.kt',
    'packages/kt-client/src/test/kotlin/dev/pyric/e2e/AppCheckLiveBridgeTest.kt',
    'packages/kt-client/src/test/kotlin/dev/pyric/e2e/FunctionsLiveHostConformanceTest.kt',
    LIVE_HOST_CONFORMANCE_TEST,
    FUNCTIONS_LIVE_HOST_TEST,
  ],
  hostConformanceTests: [
    LIVE_HOST_CONFORMANCE_TEST,
    FUNCTIONS_LIVE_HOST_TEST,
  ],
});
