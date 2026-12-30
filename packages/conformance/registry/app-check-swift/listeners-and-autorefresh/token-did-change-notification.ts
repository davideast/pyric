import {
  LIVE_HOST_AUTOREFRESH_CONFORMANCE_TEST,
  LIVE_HOST_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 10,
  api: 'Notification.Name.AppCheckTokenDidChange / AppCheckTokenNotificationKey / AppCheckAppNameNotificationKey',
  behavior: 'Posts FIRAppCheckAppCheckTokenDidChangeNotification with the refreshed JWT string and FirebaseApp.name in userInfo whenever a standard token changes, while skipping cached hits and limited-use mints.',
  featureKeys: [
    'AppCheckTokenDidChange',
    'AppCheckTokenDidChangeNotification',
    'AppCheckTokenNotificationKey',
    'AppCheckAppNameNotificationKey',
  ],
  status: 'conforms',
  evidence: 'Verified in `packages/swift-client/Tests/PyricAppCheckTests/AppCheckUnitTests.swift` (cachingForceRefreshExpiryLimitedUseAndNotifications), `packages/swift-client/Tests/PyricAppCheckTests/AppCheckAutoRefreshUnitTests.swift`, `packages/swift-client/Tests/PyricAppCheckTests/AppCheckLiveHostTests.swift` (mintsRealSandboxAppCheckJwtsOverLiveWebSocket), and `packages/swift-client/Tests/PyricAppCheckTests/AppCheckAutoRefreshLiveHostTests.swift` (postsTokenDidChangeNotificationsAndSuppressesNonChangesOverLiveHost and proactivelyRenewsAheadOfExpiryWithRealClockOverLiveHost), covering exact raw notification name and `userInfo` keys, `AppCheckTokenDidChangeNotification`, scoped and wildcard observers, multi-app isolation, observer removal and late-observer non-replay, serialized commit-order and re-entrant delivery, and suppression on cached hits, replayed identical JWTs (while updating expiry), failed refreshes, and cold or warm limited-use mints.',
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
