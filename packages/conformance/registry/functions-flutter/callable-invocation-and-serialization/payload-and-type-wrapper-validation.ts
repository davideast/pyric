import { LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 30,
  api: 'encodeCallableData() / decodeCallableData() non-finite double & unknown @type validation',
  behavior: 'Throws ArgumentError on non-finite double values (NaN, +-Infinity) or non-String map keys, and rejects unrecognized @type protobuf wrappers.',
  featureKeys: ['rejects non-finite doubles and non-String map keys'],
  status: 'conforms',
  evidence: 'Verified in `packages/flutter-client/test/functions/functions_serializer_and_url_test.dart`, `packages/flutter-client/test/functions/functions_serialization_unit_test.dart`, and `packages/flutter-client/test/live_host/functions_payload_validation_live_host_test.dart` (pre-flight `ArgumentError` on root, nested, and typed-list `NaN`/`+-Infinity` on both Dart VM and dart2js, non-String map keys, out-of-range `BigInt`, unsupported types, and cyclic containers across `call()`, direct invocation, and `stream()` with zero limited-use App Check mints and zero HTTP requests; `decodeCallableData` `ArgumentError` on non-finite numbers including overflowing `1e309`/`-1e309`, non-String map keys, unsupported types, and cycles, and `FormatException` on unknown string, empty, and non-String non-null `@type` wrappers plus malformed/out-of-range `Int64Value`/`UInt64Value` including `UInt64Value` `"-0"`, while keeping `{"@type": null}` as a plain map; mapped to `FirebaseFunctionsException(code: "internal")` across real v2/v1 `onCall` `result`, `data` envelopes, `HttpsError.details`, and SSE chunks/results, plus server-side 500 `INTERNAL` on outbound non-finite returns and inbound unknown/malformed `@type`).',
  tests: [
    'packages/flutter-client/test/functions/functions_serializer_and_url_test.dart',
    'packages/flutter-client/test/functions/functions_serialization_unit_test.dart',
    'packages/flutter-client/test/live_host/functions_payload_validation_live_host_test.dart',
    LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST],
});
