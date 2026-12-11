import {
  LIVE_HOST_CONFORMANCE_TEST,
  LIVE_HOST_TOOLS_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 30,
  api: "Tool.googleSearch() / Tool.codeExecution() / RetrievalConfig / ImageConfig",
  behavior: "Serializes googleSearch, codeExecution, RetrievalConfig (latLng and languageCode), and ImageConfig wire fields on GenerateContentRequest.",
  featureKeys: ["Tool.googleSearch", "Tool.codeExecution", "RetrievalConfig", "ImageConfig"],
  status: "conforms",
  evidence: "Verified in `packages/swift-client/Tests/PyricAITests/PyricAIUnitTests.swift` (requestConfigurationSerialization) and `packages/swift-client/Tests/PyricAITests/PyricAILiveHostStructuredOutputAndToolsTests.swift` (builtInToolsRetrievalConfigAndImageConfigOverLiveHost).",
  tests: [
    "packages/swift-client/Tests/PyricAITests/PyricAIUnitTests.swift",
    "packages/swift-client/Tests/PyricAITests/PyricAILiveHostStructuredOutputAndToolsTests.swift",
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_TOOLS_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_CONFORMANCE_TEST, LIVE_HOST_TOOLS_CONFORMANCE_TEST],
});
