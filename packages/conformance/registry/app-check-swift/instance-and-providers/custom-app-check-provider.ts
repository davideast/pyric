import { LIVE_HOST_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 50,
  api: 'AppCheckProvider / AppCheckProviderFactory (custom implementation)',
  behavior: 'Bridges completion-handler AppCheckProvider conformers (including non-Sendable Objective-C/Swift conformers) to async getToken() and falls back getLimitedUseToken() to getToken() when unoverridden.',
  featureKeys: ['AppCheckProvider', 'AppCheckProviderFactory'],
  status: 'conforms',
  evidence: 'Verified in `packages/swift-client/Tests/PyricAppCheckTests/AppCheckUnitTests.swift` (cachingForceRefreshExpiryLimitedUseAndNotifications), `packages/swift-client/Tests/PyricAITests/PyricAIStreamChatAndAppCheckTests.swift`, and `packages/swift-client/Tests/PyricAppCheckTests/AppCheckProvidersAndScopingLiveHostTests.swift` (customNonSendableProviderBridgesAsyncAndLimitedUseOverLiveHost).',
  tests: [
    'packages/swift-client/Tests/PyricAppCheckTests/AppCheckUnitTests.swift',
    'packages/swift-client/Tests/PyricAITests/PyricAIStreamChatAndAppCheckTests.swift',
    'packages/swift-client/Tests/PyricAppCheckTests/AppCheckProvidersAndScopingLiveHostTests.swift',
    LIVE_HOST_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_CONFORMANCE_TEST],
});
