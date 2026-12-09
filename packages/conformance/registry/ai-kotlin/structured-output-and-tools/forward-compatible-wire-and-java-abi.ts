import { LIVE_HOST_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 30,
  api: "CitationMetadata / HarmSeverity / forward-compatible wire part skipping / @JvmStatic & @JvmOverloads ABI",
  behavior: "Skips unknown future wire part keys, maps unrecognized harm and modality enums to UNKNOWN or UNSPECIFIED, decodes CitationMetadata publication dates, and exposes upstream Java static/overload signatures.",
  featureKeys: ["CitationMetadata", "HarmSeverity"],
  status: "conforms",
  evidence: "Verified in `packages/kt-client/src/test/kotlin/dev/pyric/ai/FirebaseAiJavaAbiAndCodecEdgeTest.kt`, `packages/kt-client/src/test/java/dev/pyric/e2e/FirebaseAiJavaAbiSmokeHelper.java`, and `packages/kt-client/src/test/kotlin/dev/pyric/e2e/AiLiveHostStructuredOutputAndWireConformanceTest.kt` (forwardCompatibleWireDecodingAndJavaAbiRoundTripOverLiveHost).",
  tests: [
    "packages/kt-client/src/test/kotlin/dev/pyric/ai/FirebaseAiJavaAbiAndCodecEdgeTest.kt",
    "packages/kt-client/src/test/java/dev/pyric/e2e/FirebaseAiJavaAbiSmokeHelper.java",
    "packages/kt-client/src/test/kotlin/dev/pyric/e2e/AiLiveHostStructuredOutputAndWireConformanceTest.kt",
    LIVE_HOST_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_CONFORMANCE_TEST],
});
