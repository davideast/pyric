import 'fake-indexeddb/auto';
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { deleteApp, FirebaseError, type FirebaseApp } from 'pyric/app';
import { createAppForSandbox } from 'pyric/app/internal';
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
  EEP_OFF_NOT_COMPARED,
  replayAuthSignInEmailEnumerationProtectionOff,
  type AuthEmailEnumerationProtectionOffReplaySession,
} from '../../../../conformance/src/auth-signin-email-enumeration-protection-off-replay.ts';
import {
  replayMismatches,
  type Behavior,
  type Replay,
} from '../../../../conformance/src/capture/sdk-scenarios/replay-comparison.ts';

const VALID_PASSWORD = 'ProbePassword!123';
const WRONG_PASSWORD = 'DefinitelyWrong!999';

function load(stem: string): Behavior {
  return (
    JSON.parse(
      readFileSync(
        new URL(`../../../../conformance/observations/auth/${stem}.json`, import.meta.url),
        'utf8',
      ),
    ) as { behavior: Behavior }
  ).behavior;
}

function expectReplay(replay: Replay): void {
  expect(replayMismatches(replay)).toEqual([]);
}

let appSeq = 0;

function inPageEepOffSession(): AuthEmailEnumerationProtectionOffReplaySession {
  const sandbox = initializeSandbox();
  appSeq += 1;
  const runNum = appSeq;
  const app: FirebaseApp = createAppForSandbox(
    sandbox,
    { projectId: 'demo-auth-eep-off', apiKey: 'demo-inpage-eep-off-key' },
    `inpage-eep-off-${runNum}`,
  );
  const auth = getAuth(app);
  const existingUid = `inpage-eep-off-existing-${runNum}`;
  const existingEmail = `inpage-eep-off-existing-${runNum}@example.com`;
  const passwordlessUid = `inpage-eep-off-passwordless-${runNum}`;
  const passwordlessEmail = `inpage-eep-off-passwordless-${runNum}@example.com`;
  const disabledUid = `inpage-eep-off-disabled-${runNum}`;
  const disabledEmail = `inpage-eep-off-disabled-${runNum}@example.com`;
  const unknownEmail = `inpage-eep-off-unknown-${runNum}@example.com`;

  authSandbox.createUser(auth, {
    uid: existingUid,
    email: existingEmail,
    password: VALID_PASSWORD,
  });
  authSandbox.createUser(auth, {
    uid: passwordlessUid,
    email: passwordlessEmail,
  });
  authSandbox.createUser(auth, {
    uid: disabledUid,
    email: disabledEmail,
    password: VALID_PASSWORD,
    disabled: true,
  });
  authSandbox.setEmailEnumerationProtection(auth, false);

  return {
    context: {
      auth,
      firebaseErrorCtor: FirebaseError,
      unknownEmail,
      existingEmail,
      passwordlessEmail,
      disabledEmail,
      validPassword: VALID_PASSWORD,
      wrongPassword: WRONG_PASSWORD,
      uidsToScrub: [existingUid, passwordlessUid, disabledUid],
      signInWithEmailAndPassword: (inst, email, password) =>
        signInWithEmailAndPassword(inst as never, email, password),
      signInWithEmailCredential: (inst, email, password) =>
        signInWithCredential(inst as never, EmailAuthProvider.credential(email, password)),
      signOut: (inst) => signOut(inst as never),
    },
    getEmailEnumerationProtection: () => authSandbox.getEmailEnumerationProtection(auth),
    cleanup: async () => {
      try {
        await deleteApp(app);
      } catch {
        // Best-effort app disposal.
      }
      sandbox.dispose();
    },
  };
}

describe('Auth sign-in with Email Enumeration Protection off oracle capture (in-page pyric/auth)', () => {
  it('auth-signin-email-enumeration-protection-off (auth#14a, auth#15b)', async () => {
    const production = load('auth-signin-email-enumeration-protection-off');
    expect(production.emailPrivacy).toEqual({
      enabledDuringCapture: false,
      readinessConfirmedViaSignInMethods: true,
    });
    const pyric = await replayAuthSignInEmailEnumerationProtectionOff(inPageEepOffSession());
    expectReplay({ production, pyric, notCompared: EEP_OFF_NOT_COMPARED });
  });
});
