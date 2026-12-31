import { describe, expect, spyOn, test } from 'bun:test';
import { FirebaseError } from 'pyric/app';
import {
  EmailAuthProvider,
  getAuth,
  sandbox as authSandbox,
  signInWithCredential,
  signInWithEmailAndPassword,
  signOut,
} from 'pyric/auth';
import { initializeSandbox } from 'pyric/sandbox';
import {
  diagnoseCaptureFailure,
  planCaptureRun,
} from '../../../../scripts/ci/oracle-capture-plan.ts';
import { assertValidObservationEnvelope } from '../../../../scripts/ci/oracle-observation-diff.ts';
import { listProbeFiles } from '../../probes/load.ts';
import {
  observeEmailEnumerationProtectionOffSignIn,
  probe as eepOffSignInProbe,
  type EmailEnumerationProtectionOffSignInContext,
} from '../../probes/auth/auth-signin-email-enumeration-protection-off.ts';
import { rig as authEmailPrivacyRig } from '../../rigs/auth-email-privacy.ts';
import { loadRigManifests } from '../../rigs/load.ts';
import {
  AUTH_EMAIL_PRIVACY_RIG_CONFIG,
  runAuthEmailPrivacyProbesCli,
} from '../../src/auth-email-privacy-probes.ts';
import { observationExceptions } from '../../exceptions/load.ts';
import { allCompatibilityRows } from '../../registry/index.ts';
import { loadObservations } from '../../src/ledger.ts';
import { surfaceDescriptors } from '../../surfaces/load.ts';
import {
  loadModularProbes,
  printModularProbePreview,
  selectModularProbes,
} from '../../src/sdk-probes.ts';
import { loadPendingRowLinkObservations } from '../../src/staged-captures.ts';
import { validateCompatibilityRegistry } from '../../src/validate-registry.ts';
import { expectStagedUntilCaptured } from './staged-capture-assertions.ts';

const RIG_ID = 'auth-email-privacy';
const PROBE_ID = 'auth-signin-email-enumeration-protection-off';

function buildSandboxContext(
  auth: ReturnType<typeof getAuth>,
): EmailEnumerationProtectionOffSignInContext {
  return {
    auth,
    firebaseErrorCtor: FirebaseError,
    unknownEmail: 'unknown-eep-off@example.com',
    existingEmail: 'existing-eep-off@example.com',
    passwordlessEmail: 'passwordless-eep-off@example.com',
    disabledEmail: 'disabled-eep-off@example.com',
    validPassword: 'ProbePassword!123',
    wrongPassword: 'DefinitelyWrong!999',
    uidsToScrub: ['uid-existing', 'uid-passwordless', 'uid-disabled'],
    signInWithEmailAndPassword: (inst, email, password) =>
      signInWithEmailAndPassword(inst as never, email, password),
    signInWithEmailCredential: (inst, email, password) =>
      signInWithCredential(inst as never, EmailAuthProvider.credential(email, password)),
    signOut: (inst) => signOut(inst as never),
  };
}

describe('auth-email-privacy rig and staged EEP-off sign-in probe', () => {
  test('registers as a staged probe owned by auth-email-privacy and excluded from sdk-probes', async () => {
    expect(authEmailPrivacyRig.automation).toBe('credentialed');
    expect(authEmailPrivacyRig.probeDeclaredOwnership).toBe(true);
    expect(authEmailPrivacyRig.safety.unattendedSafe).toBe(true);
    expect(AUTH_EMAIL_PRIVACY_RIG_CONFIG.rig).toBe(RIG_ID);
    expect(AUTH_EMAIL_PRIVACY_RIG_CONFIG.versionField).toBe('fbSdkVersion');

    expect(eepOffSignInProbe.rig).toBe(RIG_ID);
    expect(eepOffSignInProbe.requires).toEqual(['web-config', 'admin-auth']);
    expect(eepOffSignInProbe.oracleTier).toBe('live-firebase-backend');
    expect(eepOffSignInProbe.pendingRowLink).toBe(true);
    expect(eepOffSignInProbe.matrixRow).toBe('');
    expect(eepOffSignInProbe.rowIds).toEqual([]);

    const loaded = await loadModularProbes(RIG_ID);
    expect(loaded.map((entry) => entry.id)).toContain(PROBE_ID);

    const sdkLoaded = await loadModularProbes('sdk-probes');
    expect(sdkLoaded.map((entry) => entry.id)).not.toContain(PROBE_ID);

    const unfilteredIds = new Set(
      selectModularProbes(loaded, [], RIG_ID, {
        includeUncapturedStaged: false,
      }).map((entry) => entry.id),
    );
    expectStagedUntilCaptured(PROBE_ID, {
      rig: RIG_ID,
      filterFlag: '--probe',
      filterValueFor: (name) => name,
      whenUncaptured(name) {
        expect(unfilteredIds.has(name)).toBe(false);
      },
      whenCaptured(name) {
        expect(unfilteredIds.has(name)).toBe(true);
      },
    });

    const explicit = selectModularProbes(loaded, ['--probe', PROBE_ID], RIG_ID, {
      includeUncapturedStaged: false,
    });
    expect(explicit.map((entry) => entry.id)).toEqual([PROBE_ID]);

    const previewLines: string[] = [];
    printModularProbePreview({
      rig: RIG_ID,
      scriptPath: AUTH_EMAIL_PRIVACY_RIG_CONFIG.scriptPath,
      probes: loaded,
      log: (line) => previewLines.push(line),
    });
    expect(previewLines.some((line) => line.includes(PROBE_ID) && line.includes('[pendingRowLink]'))).toBe(true);

    const logSpy = spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await runAuthEmailPrivacyProbesCli(['--probe', PROBE_ID], {}, false);
      const printed = logSpy.mock.calls.map((args) => String(args[0] ?? '')).join('\n');
      expect(printed).toContain('[auth-email-privacy] INERT preview');
      expect(printed).toContain(PROBE_ID);
    } finally {
      logSpy.mockRestore();
    }
  });

  test('stays manual-dispatch only on oracle-capture.yml and routes through capture-write WIF on ubuntu-latest', async () => {
    const captureEnv = {
      GITHUB_REF: 'refs/heads/main',
      CAPTURE_WIF_PROVIDER: 'projects/1/locations/global/workloadIdentityPools/c/providers/gh',
      CAPTURE_SA_EMAIL: 'capture-sa@example.iam.gserviceaccount.com',
    };

    const pushPlan = await planCaptureRun(
      { ...captureEnv, GITHUB_EVENT_NAME: 'push' },
      {
        stagedTargets: [
          {
            rig: RIG_ID,
            observationName: PROBE_ID,
            filterFlag: '--probe',
            filterValue: PROBE_ID,
          },
        ],
        pendingPrefixRigs: [],
      },
    );
    expect(pushPlan.shouldRun).toBe(false);
    expect(pushPlan.invocations).toEqual([]);

    const dispatchPlan = await planCaptureRun({
      ...captureEnv,
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      CAPTURE_RUNNER_OS: 'ubuntu-latest',
      INPUT_RIG: RIG_ID,
      INPUT_FILTER: PROBE_ID,
    });
    expect(dispatchPlan.shouldRun).toBe(true);
    expect(dispatchPlan.needsCaptureWif).toBe(true);
    expect(dispatchPlan.needsParityWif).toBe(false);
    expect(dispatchPlan.invocations).toEqual([
      {
        rig: RIG_ID,
        script: 'packages/conformance/src/auth-email-privacy-probes.ts',
        args: ['--write', '--probe', PROBE_ID],
        wifTier: 'capture-write',
      },
    ]);

    const macPlan = await planCaptureRun({
      ...captureEnv,
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      CAPTURE_RUNNER_OS: 'macos-latest',
      INPUT_RIG: RIG_ID,
      INPUT_FILTER: PROBE_ID,
    });
    expect(macPlan.shouldRun).toBe(false);

    const logSpy = spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const skippedPlan = await planCaptureRun({
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        GITHUB_REF: 'refs/heads/main',
        INPUT_RIG: RIG_ID,
        INPUT_FILTER: PROBE_ID,
      });
      expect(skippedPlan.shouldRun).toBe(false);
      expect(skippedPlan.skippedRigs).toEqual([RIG_ID]);
    } finally {
      logSpy.mockRestore();
    }

    const diag = diagnoseCaptureFailure(
      RIG_ID,
      "Permission 'firebaseauth.configs.update' denied on resource 'projects/demo-oracle'",
      { CAPTURE_SA_EMAIL: 'capture-sa@example.iam.gserviceaccount.com' },
    );
    expect(diag).toContain('firebaseauth.configs.update');
    expect(diag).toContain('roles/firebaseauth.admin');
  });

  test('validates cleanly for both staged uncaptured state and a simulated unlinked observation', async () => {
    const rigManifests = await loadRigManifests();
    const probeFiles = listProbeFiles();
    const pendingRowLinkObservations = loadPendingRowLinkObservations();
    const currentObservations = loadObservations();

    const currentProblems = validateCompatibilityRegistry({
      rows: allCompatibilityRows,
      descriptors: surfaceDescriptors,
      observations: currentObservations,
      observationExceptions,
      rigManifests,
      probeFiles,
      pendingRowLinkObservations,
    });
    expect(currentProblems).toEqual([]);

    const withoutExisting = currentObservations.filter((obs) => obs.name !== PROBE_ID);
    const simulatedRaw = {
      name: PROBE_ID,
      matrixRow: '',
      rowIds: [] as string[],
      description: eepOffSignInProbe.description,
      observedAt: '2026-12-31T00:00:00.000Z',
      oracleTier: 'live-firebase-backend' as const,
      fbSdkVersion: '13.5.0',
      projectId: 'demo-oracle',
      behavior: {
        emailPrivacy: {
          enabledDuringCapture: false,
          readinessConfirmedViaSignInMethods: true,
        },
      },
    };
    expect(() =>
      assertValidObservationEnvelope(
        `packages/conformance/observations/auth/${PROBE_ID}.json`,
        `${JSON.stringify(simulatedRaw, null, 2)}\n`,
      ),
    ).not.toThrow();

    const capturedProblems = validateCompatibilityRegistry({
      rows: allCompatibilityRows,
      descriptors: surfaceDescriptors,
      observations: [
        ...withoutExisting,
        {
          file: `${PROBE_ID}.json`,
          surfaceDir: 'auth',
          name: PROBE_ID,
          matrixRow: '',
          rowIds: [],
          observedAt: simulatedRaw.observedAt,
          oracleTier: simulatedRaw.oracleTier,
          fbSdkVersion: simulatedRaw.fbSdkVersion,
          behavior: simulatedRaw.behavior,
          raw: simulatedRaw,
        },
      ],
      observationExceptions,
      rigManifests,
      probeFiles,
      pendingRowLinkObservations,
    });
    expect(capturedProblems).toEqual([]);
  }, 30_000);

  test('observes all auth#14a and auth#15b arms deterministically against pyric/auth with protection off', async () => {
    const sandbox = initializeSandbox();
    try {
      const auth = getAuth(sandbox);
      authSandbox.seedUsers(auth, [
        { uid: 'uid-existing', email: 'existing-eep-off@example.com', password: 'ProbePassword!123' },
        { uid: 'uid-passwordless', email: 'passwordless-eep-off@example.com' },
        { uid: 'uid-disabled', email: 'disabled-eep-off@example.com', password: 'ProbePassword!123' },
      ]);
      authSandbox.updateUser(auth, 'uid-disabled', { disabled: true });
      authSandbox.setEmailEnumerationProtection(auth, false);

      const ctx = buildSandboxContext(auth);
      const first = await observeEmailEnumerationProtectionOffSignIn(ctx);
      const second = await observeEmailEnumerationProtectionOffSignIn(ctx);
      expect(first).toEqual(second);

      const expectedNotFound = {
        threw: true,
        errorName: 'FirebaseError',
        isFirebaseError: true,
        code: 'auth/user-not-found',
        message: 'Firebase: Error (auth/user-not-found).',
        currentUserRemainsNull: true,
      };
      const expectedWrongPassword = {
        threw: true,
        errorName: 'FirebaseError',
        isFirebaseError: true,
        code: 'auth/wrong-password',
        message: 'Firebase: Error (auth/wrong-password).',
        currentUserRemainsNull: true,
      };
      expect(first.unknownEmail).toEqual({
        signInWithEmailAndPassword: expectedNotFound,
        signInWithCredential: expectedNotFound,
      });
      expect(first.wrongPassword).toEqual({
        signInWithEmailAndPassword: expectedWrongPassword,
        signInWithCredential: expectedWrongPassword,
      });
      expect(first.passwordlessAccount).toEqual({
        signInWithEmailAndPassword: expectedWrongPassword,
        signInWithCredential: expectedWrongPassword,
      });

      const disabled = first.disabledAccount as Record<string, Record<string, unknown>>;
      for (const arm of [
        'signInWithEmailAndPasswordRightPassword',
        'signInWithEmailAndPasswordWrongPassword',
        'signInWithCredentialRightPassword',
        'signInWithCredentialWrongPassword',
      ]) {
        expect(disabled[arm]?.threw).toBe(true);
        expect(disabled[arm]?.isFirebaseError).toBe(true);
        expect(disabled[arm]?.code).toBe('auth/user-disabled');
        expect(disabled[arm]?.currentUserRemainsNull).toBe(true);
      }

      const serialized = JSON.stringify(first);
      expect(serialized).not.toContain('@example.com');
      expect(serialized).not.toContain('uid-');
    } finally {
      sandbox.dispose();
    }
  });

  test('scrubs echoed emails and UIDs, signs out after unexpected resolve, and rethrows transient errors', async () => {
    const authState: { currentUser: { uid: string } | null } = { currentUser: null };
    let signOutCalls = 0;
    const baseCtx: EmailEnumerationProtectionOffSignInContext = {
      auth: authState,
      firebaseErrorCtor: FirebaseError,
      unknownEmail: 'missing@example.com',
      existingEmail: 'known@example.com',
      passwordlessEmail: 'nopw@example.com',
      disabledEmail: 'off@example.com',
      validPassword: 'ProbePassword!123',
      wrongPassword: 'DefinitelyWrong!999',
      uidsToScrub: ['uid-1'],
      signInWithEmailAndPassword: async (_auth, email) => {
        if (email === 'missing@example.com') {
          authState.currentUser = { uid: 'uid-1' };
          return { user: { uid: 'uid-1' } };
        }
        throw new FirebaseError('auth/wrong-password', `rejected ${email} for uid-1`);
      },
      signInWithEmailCredential: async (_auth, email) => {
        throw new FirebaseError('auth/user-not-found', `missing ${email}`);
      },
      signOut: async () => {
        signOutCalls += 1;
        authState.currentUser = null;
      },
    };

    const observed = await observeEmailEnumerationProtectionOffSignIn(baseCtx);
    const unknown = observed.unknownEmail as Record<string, Record<string, unknown>>;
    const wrong = observed.wrongPassword as Record<string, Record<string, unknown>>;
    expect(unknown.signInWithEmailAndPassword?.threw).toBe(false);
    expect(unknown.signInWithEmailAndPassword?.currentUserRemainsNull).toBe(false);
    expect(unknown.signInWithCredential?.currentUserRemainsNull).toBe(true);
    expect(unknown.signInWithCredential?.message).toBe('missing <email>');
    expect(wrong.signInWithEmailAndPassword?.message).toBe('rejected <email> for <uid>');
    expect(signOutCalls).toBe(1);

    await expect(
      observeEmailEnumerationProtectionOffSignIn({
        ...baseCtx,
        signInWithEmailAndPassword: async () => {
          throw new FirebaseError('auth/too-many-requests', 'Firebase: Error (auth/too-many-requests).');
        },
      }),
    ).rejects.toThrow(/auth\/too-many-requests/);
  });
});
