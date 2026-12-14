import { LIVE_HOST_TOKEN_LIFECYCLE_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 30,
  api: 'PyricFirebaseAppCheckPlatform.getToken(false) (concurrent in-flight coalescing)',
  behavior: 'Coalesces concurrent getToken(false) callers onto a single in-flight appCheck.getToken bridge operation.',
  featureKeys: ['coalesces concurrent getToken'],
  status: 'conforms',
  evidence: 'Verified in `packages/flutter-client/test/app_check/app_check_test.dart`, `packages/flutter-client/test/app_check/app_check_token_lifecycle_test.dart`, and `packages/flutter-client/test/live_host/app_check_token_lifecycle_live_host_test.dart`, covering pre-connect and held in-flight `getToken(false)` / `getTokenResult(false)` bursts, per-app isolation on a shared bridge, inside-buffer refresh coalescing, error fan-out and retry recovery, joining an in-flight `getToken(true)` (including superseding an older unforced fetch without stale cache overwrite), and proactive auto-refresh coalescing in the unit suite, with exact wire-op counts and `pyric-admin/app-check` `verifyToken()` checks in `packages/cli/test/serve/native-flutter-appcheck-token-lifecycle-conformance.test.ts`.',
  tests: [
    'packages/flutter-client/test/app_check/app_check_test.dart',
    'packages/flutter-client/test/app_check/app_check_token_lifecycle_test.dart',
    'packages/flutter-client/test/live_host/app_check_token_lifecycle_live_host_test.dart',
    LIVE_HOST_TOKEN_LIFECYCLE_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_TOKEN_LIFECYCLE_CONFORMANCE_TEST],
});
