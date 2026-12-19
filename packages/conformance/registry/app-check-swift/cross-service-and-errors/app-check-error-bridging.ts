import { LIVE_HOST_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 20,
  api: 'AppCheckErrorCode / AppCheckErrorDomain',
  behavior: 'Maps unconfigured providers and bridge failures into AppCheckErrorCode (.unknown, .serverUnreachable, .invalidConfiguration, .keychain, .unsupported) with NSError domain com.firebase.appCheck and Swift catch pattern matching.',
  featureKeys: ['AppCheckErrorCode', 'AppCheckErrorDomain'],
  status: 'conforms',
  evidence: 'Verified in `packages/swift-client/Tests/PyricAppCheckTests/AppCheckUnitTests.swift` (bridgeWireOperationsAndErrorMapping) and `packages/swift-client/Tests/PyricAppCheckTests/AppCheckLiveHostTests.swift` (unconfiguredProvidersAndLiveHostBridgeFailuresMapToAppCheckErrorCode).',
  tests: [
    'packages/swift-client/Tests/PyricAppCheckTests/AppCheckUnitTests.swift',
    'packages/swift-client/Tests/PyricAppCheckTests/AppCheckLiveHostTests.swift',
    LIVE_HOST_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_CONFORMANCE_TEST],
});
