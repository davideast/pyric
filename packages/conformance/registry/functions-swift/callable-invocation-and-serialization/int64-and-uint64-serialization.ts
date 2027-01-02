import {
  LIVE_HOST_CONFORMANCE_TEST,
  LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 40,
  api: 'FunctionsSerializer (Int64Value / UInt64Value 64-bit integer & Foundation codecs)',
  behavior: 'Wraps 64-bit signed and unsigned integers as google.protobuf.Int64Value / UInt64Value JSON envelopes and preserves Bool vs NSNumber, NSNull, Array, and Dictionary types.',
  featureKeys: ['Int64Value', 'UInt64Value', 'FunctionsSerializer'],
  status: 'conforms',
  evidence: 'Verified in `packages/swift-client/Tests/PyricFunctionsTests/PyricFunctionsUnitTests.swift` (serializerRoundTripAndValidation), `packages/swift-client/Tests/PyricFunctionsTests/FunctionsSerializationUnitTests.swift`, `packages/swift-client/Tests/PyricFunctionsTests/PyricFunctionsLiveHostTests.swift` (regionalInt64Echo), `packages/swift-client/Tests/PyricFunctionsTests/FunctionsSerializationLiveHostTests.swift`, and `packages/swift-client/Tests/PyricFunctionsTests/FunctionsPayloadValidationLiveHostTests.swift` (native `Int`/`Int64` wrapped as `Int64Value` and `UInt`/`UInt64` wrapped as `UInt64Value` across `0`, `1`, 53-bit boundaries, `Int64.min`, `Int64.max`, and `UInt64.max`, narrow 8/16/32-bit integers and finite `Double`/`Float`/`CGFloat`/`Decimal` kept unwrapped, `Bool` vs `NSNumber(0/1)`, `NSNull`, nested `Optional`, `NSString`, `NSArray`, `NSDictionary`, `[AnyHashable: Any]`, and shared non-cyclic DAGs, lossless plain `UInt64.max` and `Int64.min` decoding, upstream iOS `@type` preservation for unknown types and missing/non-String `value` with recursive decoding, and malformed/out-of-range wrapped strings mapped to `FunctionsErrorCode.internal` across real v2, v1, and regional `onCall`, `data` envelopes, `HttpsError.details`, and SSE frames).',
  tests: [
    'packages/swift-client/Tests/PyricFunctionsTests/PyricFunctionsUnitTests.swift',
    'packages/swift-client/Tests/PyricFunctionsTests/FunctionsSerializationUnitTests.swift',
    'packages/swift-client/Tests/PyricFunctionsTests/PyricFunctionsLiveHostTests.swift',
    'packages/swift-client/Tests/PyricFunctionsTests/FunctionsSerializationLiveHostTests.swift',
    'packages/swift-client/Tests/PyricFunctionsTests/FunctionsPayloadValidationLiveHostTests.swift',
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST,
  ],
});
