import { LIVE_HOST_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 20,
  api: "FirebaseCrashlyticsKt & JVM bytecode primitive/boxed setCrashlyticsCollectionEnabled overloads",
  behavior: "Emits both primitive boolean and boxed java.lang.Boolean JVM method signatures for setCrashlyticsCollectionEnabled alongside the com.google.firebase.crashlytics.FirebaseCrashlyticsKt facade.",
  featureKeys: ["FirebaseCrashlyticsKt"],
  status: "conforms",
  evidence: "Verified in `packages/kt-client/src/test/kotlin/dev/pyric/crashlytics/FirebaseCrashlyticsTest.kt` (`singleton KTX JVM ABI overloads and per-app isolation match firebase-crashlytics`), `packages/kt-client/src/test/java/dev/pyric/e2e/FirebaseCrashlyticsJavaAbiSmokeHelper.java`, and `packages/kt-client/src/test/kotlin/dev/pyric/e2e/CrashlyticsLiveHostConformanceTest.kt` (`invokes primitive boolean and boxed Boolean setCrashlyticsCollectionEnabled overloads and FirebaseCrashlyticsKt from Java against live HostedRuntime`).",
  tests: [
    "packages/kt-client/src/test/kotlin/dev/pyric/crashlytics/FirebaseCrashlyticsTest.kt",
    "packages/kt-client/src/test/java/dev/pyric/e2e/FirebaseCrashlyticsJavaAbiSmokeHelper.java",
    "packages/kt-client/src/test/kotlin/dev/pyric/e2e/CrashlyticsLiveHostConformanceTest.kt",
    LIVE_HOST_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_CONFORMANCE_TEST],
});
