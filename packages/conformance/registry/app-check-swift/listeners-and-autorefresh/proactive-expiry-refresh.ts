import { LIVE_HOST_AUTOREFRESH_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 30,
  api: 'AppCheck background auto-refresh scheduler',
  behavior: 'Schedules background token renewal ahead of expirationDate (up to 5 minutes early) when isTokenAutoRefreshEnabled is true and posts AppCheckTokenDidChange.',
  featureKeys: ['autoRefreshRenewsExpiringToken'],
  status: 'conforms',
  evidence: 'Verified in `packages/swift-client/Tests/PyricAppCheckTests/AppCheckUnitTests.swift` (autoRefreshRenewsExpiringToken), `packages/swift-client/Tests/PyricAppCheckTests/AppCheckAutoRefreshUnitTests.swift`, `packages/swift-client/Tests/PyricAppCheckTests/AppCheckAutoRefreshLiveHostTests.swift` (proactivelyRenewsAheadOfExpiryWithRealClockOverLiveHost), and `packages/swift-client/Tests/PyricAppCheckTests/AppCheckAutoRefreshSchedulingLiveHostTests.swift`, covering real `Date()` and `Task.sleep` renewal ahead of `expirationDate` with `opWithAppCheck` AI gate acceptance, receipt-anchored 55-minute chaining, manual `token(forcingRefresh: true)` timer replacement, cancellation on `app.delete()` and `AppCheck.reset()`, 30s-to-16m exponential retry backoff (including observing a failing in-flight manual refresh), 1-year far-future clamping and re-arming, and expired-at-receipt suppression, with exact wire-op counts and `pyric-admin/app-check` `verifyToken()` checks in `packages/cli/test/serve/native-swift-appcheck-autorefresh-conformance.test.ts`.',
  tests: [
    'packages/swift-client/Tests/PyricAppCheckTests/AppCheckUnitTests.swift',
    'packages/swift-client/Tests/PyricAppCheckTests/AppCheckAutoRefreshUnitTests.swift',
    'packages/swift-client/Tests/PyricAppCheckTests/AppCheckAutoRefreshLiveHostTests.swift',
    'packages/swift-client/Tests/PyricAppCheckTests/AppCheckAutoRefreshSchedulingLiveHostTests.swift',
    LIVE_HOST_AUTOREFRESH_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_AUTOREFRESH_CONFORMANCE_TEST],
});
