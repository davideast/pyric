import { LIVE_HOST_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 30,
  api: "GenerateContentError.promptBlocked(response:) / EmptyContentError / RequestOptions(timeout:)",
  behavior: "Throws GenerateContentError.promptBlocked when promptFeedback.blockReason is set, throws EmptyContentError when candidates contain no usable parts, and forwards RequestOptions.timeout.",
  featureKeys: ["GenerateContentError.promptBlocked", "EmptyContentError", "RequestOptions"],
  status: "conforms",
  evidence: "Verified in `packages/swift-client/Tests/PyricAITests/PyricAIUnitTests.swift` (responseHelpersAndErrorCases, emptyContentAndRequestOptionsTimeout) and `packages/swift-client/Tests/PyricAITests/PyricAILiveHostErrorsAndTimeoutsTests.swift` (promptBlockedAndEmptyContentOverLiveHost, requestOptionsTimeoutEnforcementAndRecoveryOverLiveHost).",
  tests: [
    "packages/swift-client/Tests/PyricAITests/PyricAIUnitTests.swift",
    "packages/swift-client/Tests/PyricAITests/PyricAILiveHostErrorsAndTimeoutsTests.swift",
    LIVE_HOST_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_CONFORMANCE_TEST],
});
