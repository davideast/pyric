import { LIVE_HOST_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 20,
  api: "Circular Throwable.cause guard & NaN/Infinity float normalization",
  behavior: "Terminates cyclic Throwable cause graphs cleanly with [CIRCULAR REFERENCE: ...] markers and normalizes non-finite Float and Double custom keys to string literals.",
  featureKeys: ["FirebaseCrashlytics.formatCauseChain"],
  status: "conforms",
  evidence: "Verified in `packages/kt-client/src/test/kotlin/dev/pyric/crashlytics/FirebaseCrashlyticsTest.kt` (`circular cause chains record root-anchored markers without duplicating the outer throwable`, `non-finite Float and Double keys normalize to string literals across all entry points and large ints decode`) and `packages/kt-client/src/test/kotlin/dev/pyric/e2e/CrashlyticsLiveHostErrorRecordingConformanceTest.kt` (circularCauseChainsTerminateCleanlyWithMarkersAgainstLiveHost, nonFiniteFloatAndDoubleCustomKeysNormalizeToStringsAgainstLiveHost, largeFiniteFloatAndDoubleCustomKeysRoundTripAgainstLiveHost).",
  tests: [
    "packages/kt-client/src/test/kotlin/dev/pyric/crashlytics/FirebaseCrashlyticsTest.kt",
    "packages/kt-client/src/test/kotlin/dev/pyric/e2e/CrashlyticsLiveHostErrorRecordingConformanceTest.kt",
    LIVE_HOST_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_CONFORMANCE_TEST],
});
