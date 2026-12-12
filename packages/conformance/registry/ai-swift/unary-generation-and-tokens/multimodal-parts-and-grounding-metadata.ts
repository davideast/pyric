import {
  LIVE_HOST_CONFORMANCE_TEST,
  LIVE_HOST_UNARY_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 40,
  api: "InlineDataPart / FileDataPart / ExecutableCodePart / CodeExecutionResultPart / CitationMetadata / GroundingMetadata",
  behavior: "Round-trips binary InlineDataPart, FileDataPart, ExecutableCodePart, and CodeExecutionResultPart wire envelopes and decodes CitationMetadata and GroundingMetadata.",
  featureKeys: ["InlineDataPart", "FileDataPart", "ExecutableCodePart", "CodeExecutionResultPart", "CitationMetadata", "GroundingMetadata"],
  status: "conforms",
  evidence: "Verified in `packages/swift-client/Tests/PyricAITests/PyricAIUnitTests.swift` (modelContentAndPartWireRoundTrip and responseHelpersAndErrorCases) and `packages/swift-client/Tests/PyricAITests/PyricAILiveHostUnaryAndMultimodalTests.swift` (multimodalPartsAndAttributionMetadataOverLiveHost).",
  tests: [
    "packages/swift-client/Tests/PyricAITests/PyricAIUnitTests.swift",
    "packages/swift-client/Tests/PyricAITests/PyricAILiveHostUnaryAndMultimodalTests.swift",
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_UNARY_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_CONFORMANCE_TEST, LIVE_HOST_UNARY_CONFORMANCE_TEST],
});
