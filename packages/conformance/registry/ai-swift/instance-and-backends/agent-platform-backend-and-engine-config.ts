import {
  LIVE_HOST_BACKENDS_CONFORMANCE_TEST,
  LIVE_HOST_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 40,
  api: "Backend.agentPlatform(location:) / PyricAIEngineConfig (.scripted, .openai, .gemini)",
  behavior: "Configures Backend.agentPlatform(location:) defaulting to global and serializes per-instance PyricAIEngineConfig overrides onto outbound AI bridge frames.",
  featureKeys: ["Backend.agentPlatform", "PyricAIEngineConfig"],
  status: "conforms",
  evidence: "Verified in `packages/swift-client/Tests/PyricAITests/PyricAIUnitTests.swift`, `packages/swift-client/Tests/PyricAITests/PyricAIInstanceAndBackendsUnitTests.swift` (agentPlatformDefaultsAndModelNormalization, engineConfigSerializationAcrossAllVariants), and `packages/swift-client/Tests/PyricAITests/PyricAILiveHostInstanceAndBackendsTests.swift` (backendModelNormalizationAndAgentPlatformOverLiveHost, engineConfigSerializationAndClientOverrideOverLiveHost).",
  tests: [
    "packages/swift-client/Tests/PyricAITests/PyricAIUnitTests.swift",
    "packages/swift-client/Tests/PyricAITests/PyricAIInstanceAndBackendsUnitTests.swift",
    "packages/swift-client/Tests/PyricAITests/PyricAILiveHostInstanceAndBackendsTests.swift",
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_BACKENDS_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_CONFORMANCE_TEST, LIVE_HOST_BACKENDS_CONFORMANCE_TEST],
});
