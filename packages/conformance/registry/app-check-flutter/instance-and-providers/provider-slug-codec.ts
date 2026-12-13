import { LIVE_HOST_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 30,
  api: 'resolveAppCheckActivation() / normalizeProviderTypeSlug()',
  behavior: 'Resolves debugToken and siteKey metadata across AndroidDebugProvider, AppleDebugProvider, WebDebugProvider, WindowsDebugProvider, ReCaptchaV3Provider, ReCaptchaEnterpriseProvider, and legacy AndroidProvider/AppleProvider enums.',
  featureKeys: ['resolveAppCheckActivation', 'ReCaptchaV3Provider', 'ReCaptchaEnterpriseProvider'],
  status: 'conforms',
  evidence: 'Verified in `packages/flutter-client/test/app_check/app_check_test.dart`, `packages/flutter-client/test/app_check/app_check_providers_and_delegates_test.dart`, and `packages/flutter-client/test/live_host/app_check_providers_and_delegates_live_host_test.dart`, covering camelCase/snake_case/acronym/reCAPTCHA slug normalization, blank metadata and `toString()` redaction, `kIsWeb` and `defaultTargetPlatform` routing with wrapper defaults and non-default legacy enum overrides, and per-switch forced live standard and limited-use `HostedRuntime` mints verified with `pyric-admin/app-check` in `packages/cli/test/serve/native-flutter-appcheck-conformance.test.ts`.',
  tests: [
    'packages/flutter-client/test/app_check/app_check_test.dart',
    'packages/flutter-client/test/app_check/app_check_providers_and_delegates_test.dart',
    'packages/flutter-client/test/live_host/app_check_providers_and_delegates_live_host_test.dart',
    LIVE_HOST_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_CONFORMANCE_TEST],
});
