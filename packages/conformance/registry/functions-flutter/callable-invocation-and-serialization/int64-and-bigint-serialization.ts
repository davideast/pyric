import {
  LIVE_HOST_CONFORMANCE_TEST,
  LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 20,
  api: 'encodeCallableData() / decodeCallableData() (64-bit int, BigInt, Int64Value & UInt64Value)',
  behavior: 'Wraps 64-bit Dart int values outside IEEE-754 53-bit safe integer bounds and BigInt values as google.protobuf.Int64Value and decodes Int64Value and UInt64Value with full precision.',
  featureKeys: ['encodeCallableData', 'decodeCallableData', 'int64TypeUrl', 'uint64TypeUrl'],
  status: 'conforms',
  evidence: 'Verified in `packages/flutter-client/test/functions/functions_serializer_and_url_test.dart`, `packages/flutter-client/test/functions/functions_serialization_unit_test.dart`, `packages/flutter-client/test/live_host/functions_live_host_test.dart`, and `packages/flutter-client/test/live_host/functions_invocation_and_int64_live_host_test.dart` (exact 53-bit safe boundaries, `[-2^63, 2^63 - 1]` Dart `int` and `Int64List`, signed 64-bit `BigInt` as `Int64Value`, unsigned `BigInt` in `[2^63, 2^64 - 1]` as `UInt64Value`, finite doubles outside 64-bit range kept unwrapped, shared non-cyclic DAGs, full-precision `Int64Value`/`UInt64Value` decoding into `int` or `BigInt` on Dart VM and `BigInt` outside 53-bit safe bounds on dart2js with exact `BigInt.from` decimal encoding, verified over real v2, v1, and regional `onCall` raw-wire round-trips, `return-int64-matrix`, `data` envelopes, `HttpsError.details`, and SSE chunks/results).',
  tests: [
    'packages/flutter-client/test/functions/functions_serializer_and_url_test.dart',
    'packages/flutter-client/test/functions/functions_serialization_unit_test.dart',
    'packages/flutter-client/test/live_host/functions_live_host_test.dart',
    'packages/flutter-client/test/live_host/functions_invocation_and_int64_live_host_test.dart',
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_SERIALIZATION_CONFORMANCE_TEST,
  ],
});
