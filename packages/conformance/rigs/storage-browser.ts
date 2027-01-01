import type { RigManifestRecord } from './types.ts';

/**
 * Manual-dispatch modular Firebase Storage oracle rig for probes that require
 * the browser `firebase/storage` bundle and real browser `XMLHttpRequest` /
 * `Blob` execution in headless Chromium (for example `getBlob`, which throws
 * an environment-guard stub in the Node bundle).
 *
 * Kept separate from `sdk-probes`, without `autoPushSafe` in
 * `scripts/ci/oracle-capture-policies.ts`, and outside the weekly
 * `oracle-recapture.yml` matrix so Node-only `sdk-probes` runs do not install
 * Playwright Chromium and captures run only on explicit dispatch.
 */
export const rig: RigManifestRecord = {
  description:
    'Manual-dispatch modular Firebase Storage oracle runner executing the browser firebase/storage bundle in headless Chromium over a loopback origin against a live Firebase Storage bucket, with read-only CORS preflight, isolated pyric_oracle/<runId> objects, and SIGINT/SIGTERM rules restoration.',
  script: 'packages/conformance/src/storage-browser-probes.ts',
  observationPrefixes: [],
  probeDeclaredOwnership: true,
  automation: 'credentialed',
  network: 'firebase-production',
  requires: {
    env: [
      {
        name: 'PYRIC_ORACLE_PROJECT_ID',
        description:
          'Oracle Firebase project id when authenticating through Workload Identity Federation or Application Default Credentials.',
        permission:
          'roles/firebase.viewer, roles/firebaserules.admin, roles/iam.serviceAccountTokenCreator',
      },
      {
        name: 'PYRIC_ORACLE_SA_PATH',
        description:
          'Optional service-account key JSON path when not using Application Default Credentials.',
        permission:
          'roles/firebase.viewer, roles/firebaserules.admin, roles/iam.serviceAccountTokenCreator',
      },
      {
        name: 'PYRIC_ORACLE_FIREBASE_CONFIG',
        description:
          'Optional Web SDK config JSON override for the target oracle project; when unset, discovered automatically via the Firebase Management REST API.',
      },
    ],
    projectFeatures: [
      'Firebase Storage enabled with a bucket (optional PYRIC_ORACLE_STORAGE_BUCKET override) and a registered Web App.',
      'Bucket CORS configured to allow GET downloads from http://localhost:4173 (or the port set by optional PYRIC_ORACLE_STORAGE_BROWSER_PORT). The rig never mutates bucket CORS and fails closed before launching Chromium when CORS headers are missing.',
      'Firebase Authentication enabled for custom-token sign-in (service account able to call iam.serviceAccounts.signBlob under ADC).',
    ],
    local: [
      'Installed firebase, firebase-admin, and @playwright/test packages plus the Playwright Chromium browser binary (installed automatically by oracle-capture.yml via needsChromium).',
      'Free loopback port 4173 on 127.0.0.1 (override with optional PYRIC_ORACLE_STORAGE_BROWSER_PORT in 1..65535).',
    ],
  },
  safety: {
    writes:
      'Small run-scoped objects under pyric_oracle/<runId>/, one temporary custom-token Auth user (pyric-sdk-st-<runId>), and a temporary @pyric/oracle/storage rules block merge only when not already configured. Never mutates bucket CORS.',
    cleanup:
      'Signs out and closes the headless Chromium session and loopback server, deletes tracked pyric_oracle/<runId>/ objects and the temporary Auth user in finally, and restores + verifies live Storage rules in finally and on SIGINT/SIGTERM when modified.',
    unattendedSafe: true,
  },
  freshness: {
    versionField: 'fbSdkVersion',
    policy:
      'Checked by packages/conformance/src/check-observation-versions.ts against the installed firebase package version.',
  },
};
