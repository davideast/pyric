import { LIVE_HOST_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 40,
  api: 'AppCheckDebugProvider.localDebugToken() / currentDebugToken()',
  behavior: 'Generates a stable per-app UUID debug token and resolves AppCheckDebugToken ahead of FIRAAppCheckDebugToken and localDebugToken().',
  featureKeys: ['AppCheckDebugProvider', 'localDebugToken', 'currentDebugToken'],
  status: 'conforms',
  evidence: 'Verified in `packages/swift-client/Tests/PyricAppCheckTests/AppCheckUnitTests.swift` (builtInProvidersAndDebugTokenPriority) and `packages/swift-client/Tests/PyricAppCheckTests/AppCheckProvidersAndScopingLiveHostTests.swift` (debugProviderResolvesTokensAndMintsOverLiveHost, debugProviderProcessEnvironmentResolution).',
  tests: [
    'packages/swift-client/Tests/PyricAppCheckTests/AppCheckUnitTests.swift',
    'packages/swift-client/Tests/PyricAppCheckTests/AppCheckProvidersAndScopingLiveHostTests.swift',
    LIVE_HOST_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_CONFORMANCE_TEST],
});
