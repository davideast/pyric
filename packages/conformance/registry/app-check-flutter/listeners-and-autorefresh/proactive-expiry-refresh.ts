import { LIVE_HOST_AUTOREFRESH_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 30,
  api: 'PyricFirebaseAppCheckPlatform proactive expiry-buffer timer',
  behavior: 'Schedules Timer renewal 5 minutes before expireTimeMillis when isTokenAutoRefreshEnabled is true and emits the renewed token on onTokenChange.',
  featureKeys: ['schedules proactive refresh'],
  status: 'conforms',
  evidence: 'Verified in `packages/flutter-client/test/app_check/app_check_test.dart`, `packages/flutter-client/test/app_check/app_check_streams_and_autorefresh_test.dart`, and `packages/flutter-client/test/live_host/app_check_streams_and_autorefresh_live_host_test.dart`, including a real `DateTime.now()` and real `Timer` renewal against a back-dated `HostedRuntime` sandbox clock (with `opWithAppCheck` attaching the renewed JWT and `pyric-admin/app-check` `verifyToken()` plus AI gate checks after the initial token expires), multi-cycle chaining, coalescing `getToken(false)` onto an in-flight renewal, timer replacement on `getToken(true)`, cancellation on `activate()` reconfiguration, `useAppCheckEmulator()`, and `dispose()`, short-TTL and expired-at-receipt storm guards, and `ZoneSpecification`-observed 30s-to-16m exponential retry backoff (after failed or skipped-behind-failing fetches) and signed 32-bit timer-delay clamping for Flutter Web, with exact wire-op counts and renewal arrival timestamps checked in `packages/cli/test/serve/native-flutter-appcheck-autorefresh-conformance.test.ts`.',
  tests: [
    'packages/flutter-client/test/app_check/app_check_test.dart',
    'packages/flutter-client/test/app_check/app_check_streams_and_autorefresh_test.dart',
    'packages/flutter-client/test/live_host/app_check_streams_and_autorefresh_live_host_test.dart',
    LIVE_HOST_AUTOREFRESH_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_AUTOREFRESH_CONFORMANCE_TEST],
});
