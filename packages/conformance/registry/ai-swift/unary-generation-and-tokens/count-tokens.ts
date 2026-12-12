import {
  LIVE_HOST_CONFORMANCE_TEST,
  LIVE_HOST_UNARY_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 30,
  api: "GenerativeModel.countTokens(_:) / CountTokensResponse",
  behavior: "Counts prompt tokens deterministically via ai.countTokens and decodes totalTokens and per-modality promptTokensDetails.",
  featureKeys: ["GenerativeModel.countTokens", "CountTokensResponse"],
  status: "conforms",
  evidence: "Verified in `packages/swift-client/Tests/PyricAITests/PyricAIStreamChatAndAppCheckTests.swift`, `packages/swift-client/Tests/PyricAITests/PyricAILiveHostTests.swift`, and `packages/swift-client/Tests/PyricAITests/PyricAILiveHostUnaryAndMultimodalTests.swift` (countTokensDeterministicAndMultimodalOverLiveHost).",
  tests: [
    "packages/swift-client/Tests/PyricAITests/PyricAIStreamChatAndAppCheckTests.swift",
    "packages/swift-client/Tests/PyricAITests/PyricAILiveHostTests.swift",
    "packages/swift-client/Tests/PyricAITests/PyricAILiveHostUnaryAndMultimodalTests.swift",
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_UNARY_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_CONFORMANCE_TEST, LIVE_HOST_UNARY_CONFORMANCE_TEST],
});
