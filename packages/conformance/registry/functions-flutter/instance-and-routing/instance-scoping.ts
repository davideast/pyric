import {
  LIVE_HOST_CONFORMANCE_TEST,
  LIVE_HOST_ROUTING_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 10,
  api: 'FirebaseFunctions.instance / instanceFor(app:, region:) / registerWith()',
  behavior: 'Caches FirebaseFunctions singletons per (FirebaseApp, region), parses HTTP(S) region arguments into customDomain, and wires shared Pyric bridge, Auth, and App Check delegates.',
  featureKeys: ['FirebaseFunctions.instance', 'FirebaseFunctions.instanceFor', 'PyricFirebaseFunctions'],
  status: 'conforms',
  evidence: 'Verified in `packages/flutter-client/test/functions/functions_callable_unit_test.dart`, `packages/flutter-client/test/functions/functions_serializer_and_url_test.dart`, `packages/flutter-client/test/functions/functions_instance_scoping_unit_test.dart`, `packages/flutter-client/test/live_host/functions_live_host_test.dart`, and `packages/flutter-client/test/live_host/functions_instance_and_emulator_live_host_test.dart` (unified singleton cache keyed by `(appName, region, customDomain)` across `instance`, `instanceFor`, `PyricFirebaseFunctions`, and `PyricFunctions` with normalized blank/trimmed regions and HTTP(S) `customDomain` parsing, no delimiter collisions, synchronous eviction and memoized `dispose()`, eviction and disposal of stale cached instances on post-init `[DEFAULT]`, rotated `FirebaseOptions`, and `registerWith()` while preserving standalone overrides and unowned shared transports/bridges, `ws`/`wss`/`http`/`https`/IPv6/`10.0.2.2` bridge-derived origins with distinct explicit `bridgeClient` ignoring another bridge\'s registered `gatewayOrigin`, multi-app `projectId` isolation, and app-scoped registered and global Auth and App Check delegate wiring including sibling App Check resolution and zero cross-app token bleed).',
  tests: [
    'packages/flutter-client/test/functions/functions_callable_unit_test.dart',
    'packages/flutter-client/test/functions/functions_serializer_and_url_test.dart',
    'packages/flutter-client/test/functions/functions_instance_scoping_unit_test.dart',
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
