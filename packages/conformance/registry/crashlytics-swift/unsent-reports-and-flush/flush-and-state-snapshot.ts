import {
  LIVE_HOST_CONFORMANCE_TEST,
  LIVE_HOST_UNSENT_QUEUE_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 20,
  api: "Crashlytics.flush() / getState() / CrashlyticsStateSnapshot",
  behavior: "Drains all queued FIFO operations via flush() and decodes typed CrashlyticsStateSnapshot records (logs, reports, unsentReports, customKeys, userID, collectionEnabled).",
  featureKeys: ["Crashlytics.flush", "Crashlytics.getState", "CrashlyticsStateSnapshot"],
  status: "conforms",
  evidence: "Verified in `packages/swift-client/Tests/PyricCrashlyticsTests/PyricCrashlyticsUnitTests.swift`, `packages/swift-client/Tests/PyricCrashlyticsTests/CrashlyticsUnsentQueueUnitTests.swift`, `packages/swift-client/Tests/PyricCrashlyticsTests/PyricCrashlyticsLiveHostTests.swift`, and `packages/swift-client/Tests/PyricCrashlyticsTests/CrashlyticsUnsentQueueLiveHostTests.swift` (flushFifoBarrierAndTypedStateSnapshotOverLiveHost), covering FIFO draining behind a suspending App Check provider and held prior log reply, idempotent repeat flush, non-promotion of queued unsent reports, empty-app defaults without allocating a broker entry, full typed snapshot decoding (including appVersion, region, cross-platform sdkPlatform, log and breadcrumb attributes, null omission, and custom-value accessors), malformed-payload rejection, raw wire-code preservation in CrashlyticsError, and post-disconnect cancellation.",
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
