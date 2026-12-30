import {
  LIVE_HOST_AUTOREFRESH_CONFORMANCE_TEST,
  LIVE_HOST_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 20,
  api: 'AppCheck.isTokenAutoRefreshEnabled',
  behavior: 'Reads Info.plist FirebaseAppCheckTokenAutoRefreshEnabled by default and enables or cancels scheduled background renewal tasks when mutated at runtime.',
  featureKeys: ['isTokenAutoRefreshEnabled'],
  status: 'conforms',
  evidence: 'Verified in `packages/swift-client/Tests/PyricAppCheckTests/AppCheckUnitTests.swift` (autoRefreshRenewsExpiringToken), `packages/swift-client/Tests/PyricAppCheckTests/AppCheckAutoRefreshUnitTests.swift`, `packages/swift-client/Tests/PyricAppCheckTests/AppCheckLiveHostTests.swift` (mintsRealSandboxAppCheckJwtsOverLiveWebSocket), and `packages/swift-client/Tests/PyricAppCheckTests/AppCheckAutoRefreshLiveHostTests.swift` (readsInfoPlistDefaultAndTogglesAutoRefreshOverLiveHost), covering `Info.plist` `FirebaseAppCheckTokenAutoRefreshEnabled` defaults across factory entry points, cancelling armed timers, preserving active timers and backoff on redundant `true`, re-enabling near, at, and past the 5-minute buffer and after expiry, mid-flight disable without rescheduling, per-app isolation, and post-delete no-op toggling.',
  tests: [
    'packages/swift-client/Tests/PyricAppCheckTests/AppCheckUnitTests.swift',
    'packages/swift-client/Tests/PyricAppCheckTests/AppCheckAutoRefreshUnitTests.swift',
    'packages/swift-client/Tests/PyricAppCheckTests/AppCheckLiveHostTests.swift',
    'packages/swift-client/Tests/PyricAppCheckTests/AppCheckAutoRefreshLiveHostTests.swift',
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_AUTOREFRESH_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_AUTOREFRESH_CONFORMANCE_TEST,
  ],
});
