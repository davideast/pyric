import { LIVE_HOST_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 20,
  api: 'mapToAppCheckFirebaseException() / normalizeAppCheckErrorCode() / decodeWireAppCheckToken()',
  behavior: 'Strips appCheck/ and app-check/ wire error prefixes into FirebaseException(plugin: "firebase_app_check"), rejects malformed bridge token payloads with code "invalid-response", and guards disposed delegates with code "disposed".',
  featureKeys: ['normalizeAppCheckErrorCode', 'decodeWireAppCheckToken', 'mapToAppCheckFirebaseException'],
  status: 'conforms',
  evidence: 'Verified in `packages/flutter-client/test/app_check/app_check_test.dart` and `packages/flutter-client/test/live_host/app_check_errors_live_host_test.dart`, with prefixed fault frames, malformed token/expiry payloads, malformed bridge replies, `HostedRuntime` inbound validation failures, unreachable emulator sockets, and disposed delegate/root and in-flight cancellation guards exercised over a live WebSocket bridge in `packages/cli/test/serve/native-flutter-appcheck-conformance.test.ts`.',
  tests: [
    'packages/flutter-client/test/app_check/app_check_test.dart',
    'packages/flutter-client/test/live_host/app_check_errors_live_host_test.dart',
    LIVE_HOST_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_CONFORMANCE_TEST],
});
