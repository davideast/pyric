import { LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 50,
  api: 'FunctionsSerializer non-finite floating-point validation',
  behavior: 'Rejects NaN and +-Infinity Double/Float values cleanly with FunctionsErrorCode.invalidArgument before touching the HTTP transport.',
  featureKeys: ['serializerRoundTripAndValidation'],
  status: 'conforms',
  evidence: 'Verified in `packages/swift-client/Tests/PyricFunctionsTests/PyricFunctionsUnitTests.swift` (serializerRoundTripAndValidation), `packages/swift-client/Tests/PyricFunctionsTests/FunctionsSerializationUnitTests.swift`, and `packages/swift-client/Tests/PyricFunctionsTests/FunctionsPayloadValidationLiveHostTests.swift` (pre-flight `FunctionsErrorCode.invalidArgument` across `call(_:)`, `call(_:completion:)`, URL callables, and `stream(_:)` on root, nested, optional, and Foundation-wrapped `NaN`, signaling `NaN`, and `+-Infinity` for `Double`, `Float`, `CGFloat`, `NSNumber`, `NSDecimalNumber.notANumber`, and `Decimal.nan`, plus non-String dictionary keys, unsupported types, and cyclic `NSMutableArray`/`NSMutableDictionary` containers, with zero Auth or App Check token lookups and zero HTTP requests to the live host; `decode` rejects non-finite numbers including overflowing `1e309`/`-1e309` and 310-digit integers, non-String dictionary keys, and cycles; server-side non-finite returns on v2/v1 `onCall` map to `FunctionsErrorCode.internal` and raw `NaN`/`+-Infinity` JSON requests return HTTP 400).',
  tests: [
    'packages/swift-client/Tests/PyricFunctionsTests/PyricFunctionsUnitTests.swift',
    'packages/swift-client/Tests/PyricFunctionsTests/FunctionsSerializationUnitTests.swift',
    'packages/swift-client/Tests/PyricFunctionsTests/FunctionsPayloadValidationLiveHostTests.swift',
    LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST],
});
