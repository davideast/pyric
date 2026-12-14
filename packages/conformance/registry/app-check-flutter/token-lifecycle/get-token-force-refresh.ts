import {
  LIVE_HOST_CONFORMANCE_TEST,
  LIVE_HOST_TOKEN_LIFECYCLE_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 20,
  api: 'PyricFirebaseAppCheckPlatform.getToken(true) / getTokenResult(true)',
  behavior: 'Forces a fresh RS256 App Check JWT mint over appCheck.getToken regardless of cache freshness, updates the standard cache, and emits the new token on onTokenChange.',
  featureKeys: ['forceRefresh'],
  status: 'conforms',
  evidence: 'Verified in `packages/flutter-client/test/app_check/app_check_test.dart`, `packages/flutter-client/test/app_check/app_check_token_lifecycle_test.dart`, `packages/flutter-client/test/live_host/app_check_live_host_test.dart`, and `packages/flutter-client/test/live_host/app_check_token_lifecycle_live_host_test.dart` (covering both `getToken(true)` and `getTokenResult(true)`, standard and host-port cache updates, `onTokenChange` emission, immediate fresh-cache reads during an in-flight forced refresh, and preserving an earlier succeeding forced mint when a later overlapping forced refresh fails), with `pyric-admin/app-check` `verifyToken()` validation in `packages/cli/test/serve/native-flutter-appcheck-token-lifecycle-conformance.test.ts`.',
  tests: [
    'packages/flutter-client/test/app_check/app_check_test.dart',
    'packages/flutter-client/test/app_check/app_check_token_lifecycle_test.dart',
    'packages/flutter-client/test/live_host/app_check_live_host_test.dart',
    'packages/flutter-client/test/live_host/app_check_token_lifecycle_live_host_test.dart',
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_TOKEN_LIFECYCLE_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_TOKEN_LIFECYCLE_CONFORMANCE_TEST,
  ],
});
