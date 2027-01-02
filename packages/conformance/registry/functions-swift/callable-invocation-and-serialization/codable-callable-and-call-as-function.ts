import {
  LIVE_HOST_CONFORMANCE_TEST,
  LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 20,
  api: 'Callable<Request, Response> / callAsFunction(_:) / FirebaseDataEncoder / FirebaseDataDecoder',
  behavior: 'Encodes Swift Encodable requests and decodes Decodable responses (including Int64Value fields) across Callable.call(_:) and direct callAsFunction invocation.',
  featureKeys: ['Callable', 'callAsFunction', 'FirebaseDataEncoder', 'FirebaseDataDecoder'],
  status: 'conforms',
  evidence: 'Verified in `packages/swift-client/Tests/PyricFunctionsTests/PyricFunctionsUnitTests.swift` (errorMappingCompletionAndCodableCallable), `packages/swift-client/Tests/PyricFunctionsTests/FunctionsSerializationUnitTests.swift`, `packages/swift-client/Tests/PyricFunctionsTests/PyricFunctionsLiveHostTests.swift` (fullLiveHostFunctionsWorkflow), and `packages/swift-client/Tests/PyricFunctionsTests/FunctionsCodableAndCompletionLiveHostTests.swift` (named, `options`, URL, and `Request == Never` `Callable` via `call(_:)` and `callAsFunction(_:)`, lossless `Int64.min`/`Int64.max` and `UInt64.max` and exact `Int32`/`UInt32`/`Double`/`Float` wire typing, `URL`, `Decimal`, empty structs, optional and scalar `data`/`result` envelopes, custom date/data/key/non-conforming-float strategies and `userInfo` with literal `[String: Encodable]` keys, `EncodingError` and `DecodingError` propagation, and safe `DecodingError.dataCorrupted` rejection of non-finite, non-String-keyed, unsupported, and cyclic decoder inputs).',
  tests: [
    'packages/swift-client/Tests/PyricFunctionsTests/PyricFunctionsUnitTests.swift',
    'packages/swift-client/Tests/PyricFunctionsTests/FunctionsSerializationUnitTests.swift',
    'packages/swift-client/Tests/PyricFunctionsTests/PyricFunctionsLiveHostTests.swift',
    'packages/swift-client/Tests/PyricFunctionsTests/FunctionsCodableAndCompletionLiveHostTests.swift',
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST,
  ],
});
