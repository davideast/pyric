import { LIVE_HOST_ROUTING_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 20,
  api: 'FirebaseFunctions.useEmulator(host, port) / useFunctionsEmulator(origin)',
  behavior: 'Validates non-empty host and 1..65535 port bounds, brackets IPv6 addresses, and routes callable HTTP requests to http://<host>:<port>/<projectId>/<region>/<name>.',
  featureKeys: ['FirebaseFunctions.useEmulator', 'useFunctionsEmulator'],
  status: 'conforms',
  evidence: 'Verified in `packages/kt-client/src/test/kotlin/dev/pyric/functions/FirebaseFunctionsTest.kt`, `packages/kt-client/src/test/kotlin/dev/pyric/functions/FunctionsRoutingTest.kt`, and `packages/kt-client/src/test/kotlin/dev/pyric/e2e/FunctionsLiveHostInstanceAndEmulatorTest.kt` (validates non-empty host, strict host and IPv6 bracket syntax rejecting schemes, embedded ports, `userInfo`, paths, queries, fragments, backslashes, `%`, whitespace, and ASCII control characters, and `1..65535` port bounds with `IllegalArgumentException` without overwriting the active origin; validates deprecated `useFunctionsEmulator(origin)` across `http://`, `https://`, case-insensitive schemes, trailing slashes, schemeless `host:port`, and bracketed IPv6 while rejecting empty, non-HTTP(S), invalid-port, `userInfo`, query, fragment, and path origins; preserves `10.0.2.2` verbatim and explicit ports including `1`, `80`, `443`, and `65535`; rejects both methods on disposed instances with `IllegalStateException`; routes v2, v1, regional, and SSE callables over `127.0.0.1`, `localhost`, and bare, bracketed, and expanded IPv6 `::1`; switches hosts including pre-captured references independently of sibling instances; and overrides both loopback and off-machine `customDomain` and `gatewayOrigin` without falling back from a malformed `emulatorOrigin`).',
  tests: [
    'packages/kt-client/src/test/kotlin/dev/pyric/functions/FirebaseFunctionsTest.kt',
    'packages/kt-client/src/test/kotlin/dev/pyric/functions/FunctionsRoutingTest.kt',
    'packages/kt-client/src/test/kotlin/dev/pyric/e2e/FunctionsLiveHostInstanceAndEmulatorTest.kt',
    LIVE_HOST_ROUTING_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_ROUTING_CONFORMANCE_TEST],
});
