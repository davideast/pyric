import {
  LIVE_HOST_CONFORMANCE_TEST,
  LIVE_HOST_TOKEN_LIFECYCLE_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 40,
  api: 'AppCheck.limitedUseToken() / limitedUseToken(completion:)',
  behavior: 'Mints a ~5-minute single-use RS256 App Check JWT with a unique jti claim without overwriting the cached standard token or posting AppCheckTokenDidChange.',
  featureKeys: ['limitedUseToken'],
  status: 'conforms',
  evidence: 'Verified in `packages/swift-client/Tests/PyricAppCheckTests/AppCheckUnitTests.swift`, `packages/swift-client/Tests/PyricAppCheckTests/AppCheckTokenLifecycleUnitTests.swift`, `packages/swift-client/Tests/PyricAppCheckTests/AppCheckLiveHostTests.swift`, `packages/swift-client/Tests/PyricAppCheckTests/AppCheckTokenLifecycleLiveHostTests.swift` (limitedUseTokenAsyncAndCompletionIsolationOverLiveHost), and `packages/swift-client/Tests/PyricAppCheckTests/AppCheckTokenLifecycleCoalescingLiveHostTests.swift` (covering cold-cache non-population, async and completion-handler calls, concurrent non-coalesced bursts with distinct `jti` claims, isolation from held and cached standard tokens and errors, and omission of `forceRefresh` on the wire), with single-use `verifyToken(jwt, { consume: true })` replay detection verified in `packages/cli/test/serve/native-swift-appcheck-conformance.test.ts` and `packages/cli/test/serve/native-swift-appcheck-token-lifecycle-conformance.test.ts`.',
  tests: [
    'packages/swift-client/Tests/PyricAppCheckTests/AppCheckUnitTests.swift',
    'packages/swift-client/Tests/PyricAppCheckTests/AppCheckTokenLifecycleUnitTests.swift',
    'packages/swift-client/Tests/PyricAppCheckTests/AppCheckLiveHostTests.swift',
    'packages/swift-client/Tests/PyricAppCheckTests/AppCheckTokenLifecycleLiveHostTests.swift',
    'packages/swift-client/Tests/PyricAppCheckTests/AppCheckTokenLifecycleCoalescingLiveHostTests.swift',
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_TOKEN_LIFECYCLE_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_TOKEN_LIFECYCLE_CONFORMANCE_TEST,
  ],
});
