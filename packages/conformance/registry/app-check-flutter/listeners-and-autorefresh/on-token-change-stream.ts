import {
  LIVE_HOST_AUTOREFRESH_CONFORMANCE_TEST,
  LIVE_HOST_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 10,
  api: 'PyricFirebaseAppCheckPlatform.onTokenChange',
  behavior: 'Broadcasts distinct standard App Check JWT strings on onTokenChange whenever getToken, getTokenResult, or auto-refresh mints a new token, while suppressing cached hits and limited-use tokens.',
  featureKeys: ['onTokenChange'],
  status: 'conforms',
  evidence: 'Verified in `packages/flutter-client/test/app_check/app_check_test.dart`, `packages/flutter-client/test/app_check/app_check_streams_and_autorefresh_test.dart`, `packages/flutter-client/test/live_host/app_check_live_host_test.dart`, and `packages/flutter-client/test/live_host/app_check_streams_and_autorefresh_live_host_test.dart` (covering broadcast fan-out across concurrent listeners for `getToken`, `getTokenResult`, and proactive auto-refresh, suppression of cached hits, replayed identical JWT strings while still updating `expirationTime`, and cold/warm `getLimitedUseToken` calls, listener cancellation and non-replaying late subscription, per-app delegate isolation, and non-blocking `dispose()` close with a paused subscriber), with `pyric-admin/app-check` `verifyToken()` validation in `packages/cli/test/serve/native-flutter-appcheck-conformance.test.ts` and `packages/cli/test/serve/native-flutter-appcheck-autorefresh-conformance.test.ts`.',
  tests: [
    'packages/flutter-client/test/app_check/app_check_test.dart',
    'packages/flutter-client/test/app_check/app_check_streams_and_autorefresh_test.dart',
    'packages/flutter-client/test/live_host/app_check_live_host_test.dart',
    'packages/flutter-client/test/live_host/app_check_streams_and_autorefresh_live_host_test.dart',
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_AUTOREFRESH_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_AUTOREFRESH_CONFORMANCE_TEST,
  ],
});
