import { LIVE_HOST_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 40,
  api: "Crashlytics.useEmulator(withHost:port:sslEnabled:) / Crashlytics.reset()",
  behavior: "Reconfigures an instance's PyricBridgeClient endpoint (normalizing Android 10.0.2.2 and wildcard hosts to 127.0.0.1) and clears cached instances via Crashlytics.reset().",
  featureKeys: ["Crashlytics.useEmulator", "Crashlytics.reset"],
  status: "conforms",
  evidence: "Verified in `packages/swift-client/Tests/PyricCrashlyticsTests/PyricCrashlyticsUnitTests.swift` and `packages/swift-client/Tests/PyricCrashlyticsTests/PyricCrashlyticsLiveHostTests.swift`.",
  tests: [
    "packages/swift-client/Tests/PyricCrashlyticsTests/PyricCrashlyticsUnitTests.swift",
    "packages/swift-client/Tests/PyricCrashlyticsTests/PyricCrashlyticsLiveHostTests.swift",
    LIVE_HOST_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_CONFORMANCE_TEST],
});
