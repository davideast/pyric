import {
  LIVE_HOST_AUTOREFRESH_CONFORMANCE_TEST,
  LIVE_HOST_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 20,
  api: 'PyricFirebaseAppCheckPlatform.setTokenAutoRefreshEnabled(enabled) / isTokenAutoRefreshEnabled',
  behavior: 'Enables or cancels the proactive refresh timer and exposes current state via isTokenAutoRefreshEnabled.',
  featureKeys: ['setTokenAutoRefreshEnabled', 'isTokenAutoRefreshEnabled'],
  status: 'conforms',
  evidence: 'Verified in `packages/flutter-client/test/app_check/app_check_test.dart`, `packages/flutter-client/test/app_check/app_check_streams_and_autorefresh_test.dart`, `packages/flutter-client/test/live_host/app_check_live_host_test.dart`, and `packages/flutter-client/test/live_host/app_check_streams_and_autorefresh_live_host_test.dart` (covering default-enabled state, per-delegate inheritance and isolation from later root toggles, cancelling an armed timer before it fires, immediate renewal when re-enabled at the 5-minute buffer boundary or after expiry, disabling mid-flight without arming a subsequent or retry timer, backoff preservation on redundant `true` and reset on `false` to `true`, and `disposed` rejection without mutating `isTokenAutoRefreshEnabled`), with exact wire-op counts in `packages/cli/test/serve/native-flutter-appcheck-autorefresh-conformance.test.ts`.',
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
