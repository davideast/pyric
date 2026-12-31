import {
  LIVE_HOST_CONFORMANCE_TEST,
  LIVE_HOST_ERROR_RECORDING_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 20,
  api: "Crashlytics.record(exceptionModel:) / ExceptionModel / StackFrame",
  behavior: "Serializes custom ExceptionModel names, reasons, symbolicated StackFrame(symbol:file:line:) entries, and raw StackFrame.stackFrame(address:) instruction pointers.",
  featureKeys: ["ExceptionModel", "StackFrame"],
  status: "conforms",
  evidence: "Verified in `packages/swift-client/Tests/PyricCrashlyticsTests/PyricCrashlyticsUnitTests.swift`, `packages/swift-client/Tests/PyricCrashlyticsTests/CrashlyticsErrorRecordingUnitTests.swift`, `packages/swift-client/Tests/PyricCrashlyticsTests/PyricCrashlyticsLiveHostTests.swift`, and `packages/swift-client/Tests/PyricCrashlyticsTests/CrashlyticsErrorRecordingLiveHostTests.swift` (exceptionModelAndStackFramesSerializeAndSnapshotOverLiveHost), covering top-first frame order, uint32_t line conversion, 0 and 64-bit address frames with dSYM symbolication, raw symbol frames, empty-model defaults and omitted wire fields, and post-record mutation isolation.",
  tests: [
    "packages/swift-client/Tests/PyricCrashlyticsTests/PyricCrashlyticsUnitTests.swift",
    "packages/swift-client/Tests/PyricCrashlyticsTests/CrashlyticsErrorRecordingUnitTests.swift",
    "packages/swift-client/Tests/PyricCrashlyticsTests/PyricCrashlyticsLiveHostTests.swift",
    "packages/swift-client/Tests/PyricCrashlyticsTests/CrashlyticsErrorRecordingLiveHostTests.swift",
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_ERROR_RECORDING_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_ERROR_RECORDING_CONFORMANCE_TEST,
  ],
});
