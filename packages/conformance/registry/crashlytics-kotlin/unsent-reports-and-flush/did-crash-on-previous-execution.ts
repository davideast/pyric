import { LIVE_HOST_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 30,
  api: "didCrashOnPreviousExecution() / simulatePreviousCrashForTest(didCrash)",
  behavior: "Reports whether the previous app execution terminated with a fatal crash and updates local state from broker getState() or simulatePreviousCrashForTest.",
  featureKeys: ["FirebaseCrashlytics.didCrashOnPreviousExecution", "FirebaseCrashlytics.simulatePreviousCrashForTest"],
  status: "conforms",
  evidence: "Verified in `packages/kt-client/src/test/kotlin/dev/pyric/crashlytics/FirebaseCrashlyticsTest.kt`, `packages/kt-client/src/test/java/dev/pyric/e2e/FirebaseCrashlyticsJavaAbiSmokeHelper.java`, `packages/kt-client/src/test/kotlin/dev/pyric/e2e/CrashlyticsLiveHostConformanceTest.kt`, and `packages/kt-client/src/test/kotlin/dev/pyric/e2e/CrashlyticsLiveHostUnsentQueueAndStateConformanceTest.kt` (`didCrashOnPreviousExecutionSyncsFromBrokerAndTestSimulationAgainstLiveHost`).",
  tests: [
    "packages/kt-client/src/test/kotlin/dev/pyric/crashlytics/FirebaseCrashlyticsTest.kt",
    "packages/kt-client/src/test/java/dev/pyric/e2e/FirebaseCrashlyticsJavaAbiSmokeHelper.java",
    "packages/kt-client/src/test/kotlin/dev/pyric/e2e/CrashlyticsLiveHostConformanceTest.kt",
    "packages/kt-client/src/test/kotlin/dev/pyric/e2e/CrashlyticsLiveHostUnsentQueueAndStateConformanceTest.kt",
    LIVE_HOST_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_CONFORMANCE_TEST],
});
