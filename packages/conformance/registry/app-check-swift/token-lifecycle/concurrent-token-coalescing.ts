import { LIVE_HOST_TOKEN_LIFECYCLE_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 30,
  api: 'AppCheck.token(forcingRefresh: false) (concurrent in-flight coalescing)',
  behavior: 'Coalesces concurrent non-forced token(forcingRefresh: false) callers onto a single in-flight provider request so only one token is minted and one notification posted.',
  featureKeys: ['cachingForceRefreshExpiryLimitedUseAndNotifications'],
  status: 'conforms',
  evidence: 'Verified in `packages/swift-client/Tests/PyricAppCheckTests/AppCheckUnitTests.swift` (cachingForceRefreshExpiryLimitedUseAndNotifications), `packages/swift-client/Tests/PyricAppCheckTests/AppCheckTokenLifecycleUnitTests.swift`, `packages/swift-client/Tests/PyricAppCheckTests/AppCheckTokenLifecycleLiveHostTests.swift`, and `packages/swift-client/Tests/PyricAppCheckTests/AppCheckTokenLifecycleCoalescingLiveHostTests.swift`, covering pre-connect, held in-flight, and post-expiry async and completion-handler bursts, per-app isolation on a shared bridge, clearing failed in-flight mints before joiner retry, and overlapping forced refreshes, with exact wire-op counts and `pyric-admin/app-check` `verifyToken()` checks in `packages/cli/test/serve/native-swift-appcheck-token-lifecycle-conformance.test.ts`.',
  tests: [
    'packages/swift-client/Tests/PyricAppCheckTests/AppCheckUnitTests.swift',
    'packages/swift-client/Tests/PyricAppCheckTests/AppCheckTokenLifecycleUnitTests.swift',
    'packages/swift-client/Tests/PyricAppCheckTests/AppCheckTokenLifecycleLiveHostTests.swift',
    'packages/swift-client/Tests/PyricAppCheckTests/AppCheckTokenLifecycleCoalescingLiveHostTests.swift',
    LIVE_HOST_TOKEN_LIFECYCLE_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_TOKEN_LIFECYCLE_CONFORMANCE_TEST],
});
