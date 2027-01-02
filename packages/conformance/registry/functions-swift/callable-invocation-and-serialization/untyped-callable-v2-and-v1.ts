import {
  LIVE_HOST_CONFORMANCE_TEST,
  LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 10,
  api: 'Functions.httpsCallable(_ name:options:) / HTTPSCallable.call(_:) / HTTPSCallableResult.data',
  behavior: 'Invokes v2 onCall and v1 https.onCall endpoints via {"data": ...} JSON POST and unwraps either result or data response envelopes into HTTPSCallableResult.',
  featureKeys: ['HTTPSCallable', 'HTTPSCallableResult'],
  status: 'conforms',
  evidence: 'Verified in `packages/swift-client/Tests/PyricFunctionsTests/PyricFunctionsUnitTests.swift`, `packages/swift-client/Tests/PyricFunctionsTests/FunctionsSerializationUnitTests.swift`, `packages/swift-client/Tests/PyricFunctionsTests/PyricFunctionsLiveHostTests.swift` (fullLiveHostFunctionsWorkflow), and `packages/swift-client/Tests/PyricFunctionsTests/FunctionsSerializationLiveHostTests.swift` (real v2, v1, grouped, underscore, and regional `onCall` via `POST` `application/json` with sole top-level `data` key and exact UTF-8 `Content-Length`, `call()`, `call(nil)`, and `call(data)` across scalars, control characters, multi-byte UTF-8, and nested containers, `HTTPSCallableOptions` default and `requireLimitedUseAppCheckTokens`, `result` and `data` envelopes including `data` precedence over `result` and `data: null`, gzip decompression, 200 `error` envelopes, missing/non-object/malformed/trailing-token/empty/204 `FunctionsErrorCode.internal` errors, bridge-derived origin, pre-cancelled task settlement, and pre-flight `FunctionsErrorCode.invalidArgument` on empty, dot-segment, query, fragment, backslash, and ASCII control-character names).',
  tests: [
    'packages/swift-client/Tests/PyricFunctionsTests/PyricFunctionsUnitTests.swift',
    'packages/swift-client/Tests/PyricFunctionsTests/FunctionsSerializationUnitTests.swift',
    'packages/swift-client/Tests/PyricFunctionsTests/PyricFunctionsLiveHostTests.swift',
    'packages/swift-client/Tests/PyricFunctionsTests/FunctionsSerializationLiveHostTests.swift',
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST,
  ],
});
