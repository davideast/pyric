import {
  LIVE_HOST_CONFORMANCE_TEST,
  LIVE_HOST_SECURITY_CONFORMANCE_TEST,
} from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 10,
  api: "FirebaseCrashlytics App Check bridge token attachment",
  behavior: "Automatically mints and attaches a valid RS256 appCheckToken from FirebaseAppCheckPlatform onto every crashlytics.* worker-op envelope.",
  featureKeys: ["FirebaseCrashlytics.appCheckTokenAttachment"],
  status: "conforms",
  evidence: "Verified in `packages/flutter-client/test/crashlytics/crashlytics_security_and_isolation_unit_test.dart`, `packages/flutter-client/test/crashlytics/crashlytics_live_host_test.dart`, and `packages/flutter-client/test/crashlytics/crashlytics_app_check_live_host_test.dart` (automatic standard RS256 JWT minting and caching across every envelope of all 10 `crashlytics.*` ops verified with `pyric-admin/app-check` `verifyToken` for `alg`, `typ`, `sub`, `aud`, and 3600s TTL, force-refresh `jti` rotation, late activation, per-app delegate scoping for registered `PyricFirebaseAppCheckPlatform` roots and bound delegates without cross-app bleed onto unactivated apps sharing a bridge, explicit unactivated override suppression, borrowed delegate-bridge preservation across `dispose()`, custom global `FirebaseAppCheckPlatform` support while ignoring `MethodChannelFirebaseAppCheck`, omission on disposed/throttled/blank/whitespace tokens, no token leakage into `CrashlyticsBroker` state, and `invalid-argument` rejection for non-string `appCheckToken`).",
  tests: [
    "packages/flutter-client/test/crashlytics/crashlytics_security_and_isolation_unit_test.dart",
    "packages/flutter-client/test/crashlytics/crashlytics_live_host_test.dart",
    "packages/flutter-client/test/crashlytics/crashlytics_app_check_live_host_test.dart",
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_SECURITY_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [
    LIVE_HOST_CONFORMANCE_TEST,
    LIVE_HOST_SECURITY_CONFORMANCE_TEST,
  ],
});
