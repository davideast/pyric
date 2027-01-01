import {
  LIVE_HOST_CONFORMANCE_TEST,
  LIVE_HOST_UNSENT_QUEUE_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 30,
  api: "Completion-handler overloads & setCrashlyticsCollectionEnabled(nil) reset",
  behavior: "Supports Objective-C style completion callbacks on checkForUnsentReports, checkAndUpdateUnsentReports, and flush, and resets collection overrides when passed nil.",
  featureKeys: ["CrashlyticsValueNormalizer"],
  status: "conforms",
  evidence: "Verified in `packages/swift-client/Tests/PyricCrashlyticsTests/PyricCrashlyticsUnitTests.swift`, `packages/swift-client/Tests/PyricCrashlyticsTests/CrashlyticsUnsentQueueUnitTests.swift`, `packages/swift-client/Tests/PyricCrashlyticsTests/PyricCrashlyticsLiveHostTests.swift`, and `packages/swift-client/Tests/PyricCrashlyticsTests/CrashlyticsCompletionAndResetLiveHostTests.swift` (completionHandlerOverloadsFifoAndErrorDeliveryOverLiveHost, nullableCollectionResetAndInfoPlistFallbackOverLiveHost), covering synchronous FIFO enqueueing of checkForUnsentReports(completion:), checkAndUpdateUnsentReports(completion:), and flush(completion:) across interleaved record, delete, and disconnect calls, non-reentrant post-disconnect delivery, raw wire-code error propagation on write-refusing hosts without poisoning subsequent reads, explicit wire `enabled: null` reset across `Bool` and `Bool?` overloads without auto-promoting queued unsent reports, sibling isolation, restart persistence, and `Info.plist` `FirebaseCrashlyticsCollectionEnabled` `Bool`, `NSNumber`, and `NSString` fallback.",
  tests: [
    "packages/swift-client/Tests/PyricCrashlyticsTests/PyricCrashlyticsUnitTests.swift",
    "packages/swift-client/Tests/PyricCrashlyticsTests/CrashlyticsUnsentQueueUnitTests.swift",
    "packages/swift-client/Tests/PyricCrashlyticsTests/PyricCrashlyticsLiveHostTests.swift",
    "packages/swift-client/Tests/PyricCrashlyticsTests/CrashlyticsCompletionAndResetLiveHostTests.swift",
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_UNSENT_QUEUE_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_UNSENT_QUEUE_CONFORMANCE_TEST,
  ],
});
