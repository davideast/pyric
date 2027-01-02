import {
  LIVE_HOST_CONFORMANCE_TEST,
  LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 20,
  api: 'FunctionsSerializer (Int64Value / UInt64Value 64-bit Long & container codecs)',
  behavior: 'Wraps Kotlin Long values as google.protobuf.Int64Value JSON envelopes and decodes Int64Value and UInt64Value back to Long with full 64-bit precision alongside Maps, Lists, and primitive arrays.',
  featureKeys: ['Int64Value', 'UInt64Value', 'FunctionsSerializer'],
  status: 'conforms',
  evidence: 'Verified in `packages/kt-client/src/test/kotlin/dev/pyric/functions/FirebaseFunctionsTest.kt`, `packages/kt-client/src/test/kotlin/dev/pyric/functions/FunctionsSerializationTest.kt`, `packages/kt-client/src/test/kotlin/dev/pyric/e2e/FunctionsLiveHostConformanceTest.kt`, `packages/kt-client/src/test/kotlin/dev/pyric/e2e/FunctionsLiveHostInvocationAndInt64Test.kt`, and `packages/kt-client/src/test/kotlin/dev/pyric/e2e/FunctionsLiveHostPayloadValidationTest.kt` (every Kotlin `Long` including `0L`, 53-bit boundaries, `Long.MIN_VALUE`, and `Long.MAX_VALUE` wrapped as `Int64Value`, `Int`/`Short`/`Byte` and finite `Double`/`Float` including `2^63` and `1e20` kept unwrapped, `Map`, `List`, `Array`, `IntArray`, `LongArray`, `ShortArray`, `ByteArray`, `DoubleArray`, `FloatArray`, `BooleanArray`, and shared non-cyclic DAGs, full-precision `Int64Value` and `UInt64Value` decoding via `Long.parseUnsignedLong` across `[0, 2^64 - 1]` with two\'s-complement `Long` above `Long.MAX_VALUE`, unknown and null `@type` maps preserved with nested values decoded, and malformed or out-of-range wrappers mapped to `FirebaseFunctionsException` `Code.INTERNAL` across real v2, v1, and regional `onCall` raw-wire round-trips, `data` envelopes, `HttpsError.details`, and SSE `Message`/`Result` frames).',
  tests: [
    'packages/kt-client/src/test/kotlin/dev/pyric/functions/FirebaseFunctionsTest.kt',
    'packages/kt-client/src/test/kotlin/dev/pyric/functions/FunctionsSerializationTest.kt',
    'packages/kt-client/src/test/kotlin/dev/pyric/e2e/FunctionsLiveHostConformanceTest.kt',
    'packages/kt-client/src/test/kotlin/dev/pyric/e2e/FunctionsLiveHostInvocationAndInt64Test.kt',
    'packages/kt-client/src/test/kotlin/dev/pyric/e2e/FunctionsLiveHostPayloadValidationTest.kt',
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST,
  ],
});
