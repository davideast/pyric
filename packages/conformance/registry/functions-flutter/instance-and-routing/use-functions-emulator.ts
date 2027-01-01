import {
  LIVE_HOST_CONFORMANCE_TEST,
  LIVE_HOST_ROUTING_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 20,
  api: 'FirebaseFunctions.useFunctionsEmulator(host, port) / normalizeEmulatorOrigin()',
  behavior: 'Validates non-empty host and 1..65535 port bounds, brackets IPv6 addresses, normalizes 10.0.2.2 to 127.0.0.1, and routes callables to http://<host>:<port>/<projectId>/<region>/<name>.',
  featureKeys: ['useFunctionsEmulator', 'normalizeEmulatorOrigin'],
  status: 'conforms',
  evidence: 'Verified in `packages/flutter-client/test/functions/functions_callable_unit_test.dart`, `packages/flutter-client/test/functions/functions_serializer_and_url_test.dart`, `packages/flutter-client/test/functions/functions_url_routing_unit_test.dart`, `packages/flutter-client/test/live_host/functions_live_host_test.dart` (functions-live#1), and `packages/flutter-client/test/live_host/functions_instance_and_emulator_live_host_test.dart` (validates non-empty host, strict host and IPv6 bracket syntax, case-insensitive `http://`/`https://` prefixes preserving explicit ports including `80` and `443`, and `1..65535` port bounds with `ArgumentError` without overwriting the active origin; rejects `useFunctionsEmulator` on disposed instances with `FirebaseFunctionsException(code: "cancelled")`; routes v2, v1, regional, and SSE callables over `127.0.0.1`, `10.0.2.2` normalized to `127.0.0.1`, `localhost`, and bare, bracketed, and expanded IPv6 `::1`; switches hosts independently of sibling instances and overrides both loopback and off-machine `customDomain` and `gatewayOrigin`).',
  tests: [
    'packages/flutter-client/test/functions/functions_callable_unit_test.dart',
    'packages/flutter-client/test/functions/functions_serializer_and_url_test.dart',
    'packages/flutter-client/test/functions/functions_url_routing_unit_test.dart',
    'packages/flutter-client/test/live_host/functions_live_host_test.dart',
    'packages/flutter-client/test/live_host/functions_instance_and_emulator_live_host_test.dart',
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_ROUTING_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_ROUTING_CONFORMANCE_TEST,
  ],
});
