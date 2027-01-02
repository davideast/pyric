import { LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 30,
  api: 'FunctionsSerializer non-finite floating-point and map-key validation',
  behavior: 'Fails callable Task with IllegalArgumentException when encoding non-finite Double/Float values (NaN, +-Infinity), non-String map keys, or unsupported object types.',
  featureKeys: ['IllegalArgumentException', 'Double.NaN'],
  status: 'conforms',
  evidence: 'Verified in `packages/kt-client/src/test/kotlin/dev/pyric/functions/FirebaseFunctionsTest.kt`, `packages/kt-client/src/test/kotlin/dev/pyric/functions/FunctionsSerializationTest.kt`, and `packages/kt-client/src/test/kotlin/dev/pyric/e2e/FunctionsLiveHostPayloadValidationTest.kt` (pre-flight failed `Task` with `IllegalArgumentException` across `call()`, `getHttpsCallableFromUrl`, `Tasks.await`, and `Task.await()`, plus `stream()` failure, on root, nested, `DoubleArray`, and `FloatArray` `NaN`/`+-Infinity`, non-String and null map keys including `TreeMap`, unsupported object types including `Char`, `CharArray`, `Set`, `Date`, `Instant`, `UUID`, `BigInteger`, `BigDecimal`, `ULong`, custom `Number`, and objects with throwing or cyclic `toString()`, and cyclic `List`/`Map`/`Array` containers, with zero Auth or App Check token lookups and zero HTTP requests to the live host; `decode` rejects non-finite `Double`/`Float` including overflowing `1e309`/`-1e309` and 310-digit integers, non-String map keys, and cycles; server-side non-finite returns on v2/v1 `onCall` map to `Code.INTERNAL` and raw `NaN`/`+-Infinity` JSON requests return HTTP 400).',
  tests: [
    'packages/kt-client/src/test/kotlin/dev/pyric/functions/FirebaseFunctionsTest.kt',
    'packages/kt-client/src/test/kotlin/dev/pyric/functions/FunctionsSerializationTest.kt',
    'packages/kt-client/src/test/kotlin/dev/pyric/e2e/FunctionsLiveHostPayloadValidationTest.kt',
    LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST],
});
