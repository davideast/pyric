import { LIVE_HOST_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 30,
  api: 'FirebaseAppCheck background auto-refresh scheduler',
  behavior: 'Schedules background token renewal ahead of token expiration (up to 5 minutes before expireTimeMillis) when isTokenAutoRefreshEnabled is true and notifies registered listeners.',
  featureKeys: ['setTokenAutoRefreshEnabledRespectsDataCollectionFlagAndRefreshesExpiringToken'],
  status: 'conforms',
  evidence: 'Verified in `packages/kt-client/src/test/kotlin/dev/pyric/appcheck/FirebaseAppCheckTest.kt` (schedulesAutoRefreshUpToFiveMinutesBeforeExpiryAndSurvivesListenerChanges) and `packages/kt-client/src/test/kotlin/dev/pyric/e2e/AppCheckLiveBridgeTest.kt` (proactivelyRefreshesExpiringTokenOverLiveBridgeAndDeliversLateListeners), with all refreshed RS256 JWTs validated via `pyric-admin/app-check` `verifyToken()` in `packages/cli/test/serve/native-kotlin-appcheck-conformance.test.ts`.',
  tests: [
    'packages/kt-client/src/test/kotlin/dev/pyric/appcheck/FirebaseAppCheckTest.kt',
    'packages/kt-client/src/test/kotlin/dev/pyric/e2e/AppCheckLiveBridgeTest.kt',
    LIVE_HOST_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_CONFORMANCE_TEST],
});
