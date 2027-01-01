import {
  LIVE_HOST_CONFORMANCE_TEST,
  LIVE_HOST_UNSENT_QUEUE_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 10,
  api: "checkForUnsentReports() / checkAndUpdateUnsentReports() / CrashlyticsReport / sendUnsentReports() / deleteUnsentReports()",
  behavior: "Inspects queued unsent reports, annotates pending CrashlyticsReport handles with post-crash logs, custom values, and userID updates, and promotes or deletes queued reports.",
  featureKeys: ["Crashlytics.checkForUnsentReports", "Crashlytics.checkAndUpdateUnsentReports", "CrashlyticsReport", "Crashlytics.sendUnsentReports", "Crashlytics.deleteUnsentReports"],
  status: "conforms",
  evidence: "Verified in `packages/swift-client/Tests/PyricCrashlyticsTests/PyricCrashlyticsUnitTests.swift`, `packages/swift-client/Tests/PyricCrashlyticsTests/CrashlyticsUnsentQueueUnitTests.swift`, `packages/swift-client/Tests/PyricCrashlyticsTests/PyricCrashlyticsLiveHostTests.swift`, and `packages/swift-client/Tests/PyricCrashlyticsTests/CrashlyticsUnsentQueueLiveHostTests.swift` (unsentReportInspectionAnnotationSendDeleteAndIsolationOverLiveHost, newestUnsentSelectionAndConcurrentDeleteRaceOverLiveHost), covering empty-queue no-ops, newest-by-timestampMs selection with later-entry tie-breaking, concurrent deletion between checkForUnsentReports and getState, reportId-scoped CrashlyticsReport annotations (plain and formatted logs, custom-value and batch updates with nil/NSNull/boxed-nil deletion and prototype-named own keys, empty-batch suppression, and userID set/clear) isolated from sibling reports and the active session, FIFO promotion, post-send/post-delete/post-disconnect no-ops, sibling-app isolation, and restart persistence.",
  tests: [
    "packages/swift-client/Tests/PyricCrashlyticsTests/PyricCrashlyticsUnitTests.swift",
    "packages/swift-client/Tests/PyricCrashlyticsTests/CrashlyticsUnsentQueueUnitTests.swift",
    "packages/swift-client/Tests/PyricCrashlyticsTests/PyricCrashlyticsLiveHostTests.swift",
    "packages/swift-client/Tests/PyricCrashlyticsTests/CrashlyticsUnsentQueueLiveHostTests.swift",
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_UNSENT_QUEUE_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_UNSENT_QUEUE_CONFORMANCE_TEST,
  ],
});
