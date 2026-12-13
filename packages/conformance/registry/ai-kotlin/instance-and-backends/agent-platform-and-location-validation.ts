import { LIVE_HOST_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 40,
  api: "GenerativeBackend.agentPlatform(location) / InvalidLocationException",
  behavior: "Configures GenerativeBackend.agentPlatform(location) defaulting to global and rejects blank or slash-containing backend locations with InvalidLocationException.",
  featureKeys: ["GenerativeBackend.agentPlatform", "InvalidLocationException"],
  status: "conforms",
  evidence: "Verified in `packages/kt-client/src/test/kotlin/dev/pyric/ai/FirebaseAiInstanceAndDslTest.kt` (generativeBackendValidatesLocationsAndNormalizesModelResourceNames) and `packages/kt-client/src/test/kotlin/dev/pyric/e2e/AiLiveHostInstanceAndBackendsConformanceTest.kt` (agentPlatformDefaultsToGlobalRoutesUnaryCountAndStreamAndAllowsHarmBlockMethod, invalidLocationsAndMalformedModelNamesFailLocallyBeforeLiveHost).",
  tests: [
    "packages/kt-client/src/test/kotlin/dev/pyric/ai/FirebaseAiInstanceAndDslTest.kt",
    "packages/kt-client/src/test/kotlin/dev/pyric/e2e/AiLiveHostInstanceAndBackendsConformanceTest.kt",
    LIVE_HOST_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_CONFORMANCE_TEST],
});
