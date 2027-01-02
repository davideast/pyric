import { LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 30,
  api: 'HTTPSCallable.call(_:completion:) / Callable.call(_:completion:)',
  behavior: 'Executes untyped and Codable callable requests with @Sendable completion callbacks delivering (HTTPSCallableResult?, Error?) and Result<Response, Error>.',
  featureKeys: ['errorMappingCompletionAndCodableCallable'],
  status: 'conforms',
  evidence: 'Verified in `packages/swift-client/Tests/PyricFunctionsTests/PyricFunctionsUnitTests.swift` (errorMappingCompletionAndCodableCallable), `packages/swift-client/Tests/PyricFunctionsTests/FunctionsSerializationUnitTests.swift`, and `packages/swift-client/Tests/PyricFunctionsTests/FunctionsCodableAndCompletionLiveHostTests.swift` (single-delivery, non-reentrant `@Sendable` callbacks across `HTTPSCallable.call(completion:)`, `HTTPSCallable.call(_:completion:)`, `Callable.call(_:completion:)`, `Callable.callAsFunction(_:completion:)`, and `Request == Never` completion overloads on v2 and v1 `onCall` and `data` envelopes, covering success with `Int64Value`/`UInt64Value`, `HttpsError` with decoded `NSError` details, asynchronous `EncodingError`, `DecodingError`, and pre-flight `FunctionsErrorCode.invalidArgument` failures, call-time snapshotting of mutable payloads, `timeoutInterval`, and decoder strategies, non-`Sendable` `Response` decoding, and concurrent requests).',
  tests: [
    'packages/swift-client/Tests/PyricFunctionsTests/PyricFunctionsUnitTests.swift',
    'packages/swift-client/Tests/PyricFunctionsTests/FunctionsSerializationUnitTests.swift',
    'packages/swift-client/Tests/PyricFunctionsTests/FunctionsCodableAndCompletionLiveHostTests.swift',
    LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST],
});
