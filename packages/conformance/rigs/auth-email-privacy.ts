import type { RigManifestRecord } from './types.ts';

/**
 * Manual-dispatch modular Firebase Auth oracle rig for probes that require
 * project-level Email Enumeration Protection disabled
 * (`emailPrivacyConfig.enableImprovedEmailPrivacy = false`).
 *
 * Kept separate from `sdk-probes` and without `autoPushSafe` in
 * `scripts/ci/oracle-capture-policies.ts` (and omitted from the weekly
 * `oracle-recapture.yml` matrix) so pushing to `main` or running scheduled
 * sweeps never toggles a project-wide Auth setting alongside other Auth probes.
 */
export const rig: RigManifestRecord = {
  description:
    'Manual-dispatch modular Firebase Auth oracle runner for probes requiring project-level Email Enumeration Protection disabled, with zero-mutation reuse on protection-off projects and 3-attempt verified restore plus SIGINT/SIGTERM cleanup when toggling from enabled.',
  script: 'packages/conformance/src/auth-email-privacy-probes.ts',
  observationPrefixes: [],
  probeDeclaredOwnership: true,
  automation: 'credentialed',
  network: 'firebase-production',
  requires: {
    env: [
      {
        name: 'PYRIC_ORACLE_PROJECT_ID',
        description:
          'Oracle Firebase project id when authenticating through Workload Identity Federation or Application Default Credentials. May point at a project that already has Email Enumeration Protection disabled to avoid toggling project config.',
        permission: 'roles/firebase.viewer, roles/firebaseauth.admin',
      },
      {
        name: 'PYRIC_ORACLE_SA_PATH',
        description:
          'Optional service-account key JSON path when not using Application Default Credentials.',
        permission: 'roles/firebase.viewer, roles/firebaseauth.admin',
      },
      {
        name: 'PYRIC_ORACLE_FIREBASE_CONFIG',
        description:
          'Optional Web SDK config JSON override for the target oracle project; when unset, discovered automatically via the Firebase Management REST API.',
      },
    ],
    projectFeatures: [
      'Firebase Authentication enabled with the Email/Password sign-in provider and a registered Web App.',
      'No concurrent oracle-run, sdk-probes, or oracle-recapture Auth capture running while emailPrivacyConfig.enableImprovedEmailPrivacy is toggled.',
    ],
    local: ['Installed firebase and firebase-admin packages.'],
  },
  safety: {
    writes:
      'Creates run-scoped Auth test users (pyric-uprobe-*) and, only when emailPrivacyConfig.enableImprovedEmailPrivacy reads back as true, temporarily patches that single field to false via updateMask=emailPrivacyConfig.enableImprovedEmailPrivacy.',
    cleanup:
      'Restores emailPrivacyConfig.enableImprovedEmailPrivacy to true with up to 3 PATCH + GET read-back attempts in finally and on SIGINT/SIGTERM (draining any in-flight PATCH first), then deletes all run-scoped Auth test users.',
    unattendedSafe: true,
  },
  freshness: {
    versionField: 'fbSdkVersion',
    policy:
      'Checked by packages/conformance/src/check-observation-versions.ts against the installed firebase package version.',
  },
};
