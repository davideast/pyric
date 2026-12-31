import {
  LIVE_HOST_CONFORMANCE_TEST,
  LIVE_HOST_ERROR_RECORDING_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 30,
  api: "ExceptionModel.isFatal / didCrashDuringPreviousExecution()",
  behavior: "Marks reports with ExceptionModel.isFatal == true as fatal crashes and flips didCrashDuringPreviousExecution() to true.",
  featureKeys: ["Crashlytics.didCrashDuringPreviousExecution"],
  status: "conforms",
  evidence: "Verified in `packages/swift-client/Tests/PyricCrashlyticsTests/PyricCrashlyticsUnitTests.swift`, `packages/swift-client/Tests/PyricCrashlyticsTests/CrashlyticsErrorRecordingUnitTests.swift`, `packages/swift-client/Tests/PyricCrashlyticsTests/PyricCrashlyticsLiveHostTests.swift`, and `packages/swift-client/Tests/PyricCrashlyticsTests/CrashlyticsErrorRecordingLiveHostTests.swift` (fatalExceptionLifecycleRestartSyncAndIsolationOverLiveHost, deferredFatalCrashAndInFlightGetStateRaceOverLiveHost), covering setter and convenience-initializer fatal models, post-record snapshot isolation, non-fatal retention, sibling-app isolation, restart and broker-clear synchronization (including persistence after deleting deferred fatal unsent reports), in-flight getState and checkAndUpdateUnsentReports generation guards, and disconnected-instance guards.",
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
