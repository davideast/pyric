/**
 * Entry-path conformance program — `pyric/app` + `pyric/crashlytics`.
 *
 * Verifies import -> initialize -> log/recordError/flush -> user-facing read
 * (`listApps` / `getState`) -> per-app clear cleanup with zero network egress.
 */
import { initializeApp } from 'pyric/app';
import { breadcrumbs, flush, getCrashlytics, log, recordError } from 'pyric/crashlytics';
import { getCrashlyticsBroker, withIsolatedSandboxApp } from '../entry-path-support/telemetry.ts';

export async function run(): Promise<void> {
  const app = initializeApp({ projectId: 'entry-path-project' });
  const publicHandle = getCrashlytics(app, { features: [breadcrumbs()], appVersion: '1.0.0' });
  if (getCrashlytics(app, { features: [breadcrumbs()], appVersion: '1.0.0' }) !== publicHandle) {
    throw new Error('getCrashlytics did not return a cached singleton handle for app');
  }

  await withIsolatedSandboxApp(
    { projectId: 'entry-path-project' },
    'entry-path-crashlytics',
    async ({ sandbox }) => {
      const crashlytics = getCrashlytics(sandbox, { features: [breadcrumbs()], appVersion: '1.0.0' });
      log(crashlytics, 'entry-path-boot', { step: 1 });
      recordError(crashlytics, new TypeError('entry-path-boom'), { fatal: true });
      await flush(crashlytics);

      const broker = getCrashlyticsBroker(sandbox);
      const apps = broker.listApps();
      if (apps.length !== 1 || apps[0]!.reportCount !== 1 || apps[0]!.logCount !== 1) {
        throw new Error(`Unexpected Crashlytics summary after capture: ${JSON.stringify(apps)}`);
      }

      const cleared = broker.clearApp(apps[0]!.appId, 'all');
      if (cleared.clearedReports !== 1 || cleared.clearedLogs !== 1) {
        throw new Error(`Unexpected Crashlytics clear result: ${JSON.stringify(cleared)}`);
      }
      const after = broker.getState(apps[0]!.appId);
      if (after.reports.length !== 0 || after.logs.length !== 0) {
        throw new Error('Crashlytics state was not empty after clearApp');
      }
    },
  );
}
