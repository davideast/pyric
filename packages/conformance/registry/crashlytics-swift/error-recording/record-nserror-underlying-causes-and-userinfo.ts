import {
  LIVE_HOST_CONFORMANCE_TEST,
  LIVE_HOST_ERROR_RECORDING_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 10,
  api: "Crashlytics.record(error:) / record(error:userInfo:)",
  behavior: "Extracts NSError domain, code, localizedDescription, nested NSUnderlyingErrorKey cause chains, and call-site userInfo attributes into sdkPlatform == 'ios' CrashlyticsBroker reports.",
  featureKeys: ["Crashlytics.record(error:)", "CrashlyticsError"],
  status: "conforms",
  evidence: "Verified in `packages/swift-client/Tests/PyricCrashlyticsTests/PyricCrashlyticsUnitTests.swift`, `packages/swift-client/Tests/PyricCrashlyticsTests/CrashlyticsErrorRecordingUnitTests.swift`, `packages/swift-client/Tests/PyricCrashlyticsTests/PyricCrashlyticsLiveHostTests.swift`, and `packages/swift-client/Tests/PyricCrashlyticsTests/CrashlyticsNSErrorLiveHostTests.swift` (recordNSErrorCausesUserInfoAndNormalizationOverLiveHost, recordErrorStaysOrderedUnderSuspendingAppCheckOverLiveHost), covering nested, cyclic, depth-16, and value-type cause chains, call-site userInfo precedence and isolation, UInt64, Float, Int8, NSNumber, NSDecimalNumber, non-finite, null, and prototype-named attribute normalization, bare-error wire omissions, and FIFO ordering under suspending App Check attachment.",
  tests: [
    "packages/swift-client/Tests/PyricCrashlyticsTests/PyricCrashlyticsUnitTests.swift",
    "packages/swift-client/Tests/PyricCrashlyticsTests/CrashlyticsErrorRecordingUnitTests.swift",
    "packages/swift-client/Tests/PyricCrashlyticsTests/PyricCrashlyticsLiveHostTests.swift",
    "packages/swift-client/Tests/PyricCrashlyticsTests/CrashlyticsNSErrorLiveHostTests.swift",
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_ERROR_RECORDING_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_ERROR_RECORDING_CONFORMANCE_TEST,
  ],
});
