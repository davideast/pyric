import type { Probe } from '../../rigs/types.ts';
import {
  createAdminEmailPrivacyConfigClient,
  withEmailEnumerationProtectionDisabled,
} from '../../src/auth-email-privacy-session.ts';
import { withClientAuthProbeSession } from '../../src/auth-user-probe-session.ts';
import { isTransientAuthCaptureError } from '../../src/oracle-run-auth-session.ts';

const PROBE_PASSWORD = 'ProbePassword!123';
const WRONG_PASSWORD = 'DefinitelyWrong!999';

interface SignInSubjectUser {
  readonly uid: string;
}

interface SignInSubjectAuth {
  readonly currentUser: SignInSubjectUser | null;
}

export interface EmailEnumerationProtectionOffSignInContext {
  readonly auth: SignInSubjectAuth;
  readonly firebaseErrorCtor: abstract new (...args: never[]) => Error;
  readonly unknownEmail: string;
  readonly existingEmail: string;
  readonly passwordlessEmail: string;
  readonly disabledEmail: string;
  readonly validPassword: string;
  readonly wrongPassword: string;
  readonly uidsToScrub?: readonly string[];
  signInWithEmailAndPassword(
    auth: SignInSubjectAuth,
    email: string,
    password: string,
  ): Promise<unknown>;
  signInWithEmailCredential(
    auth: SignInSubjectAuth,
    email: string,
    password: string,
  ): Promise<unknown>;
  signOut(auth: SignInSubjectAuth): Promise<void>;
}

interface SignInRejectionShape {
  [key: string]: unknown;
  threw: boolean;
  errorName: string | null;
  isFirebaseError: boolean;
  code: string | null;
  message: string | null;
  currentUserRemainsNull: boolean;
}

function scrubMessage(
  raw: string,
  emailsToScrub: readonly string[],
  uidsToScrub: readonly string[],
): string {
  let scrubbed = raw;
  for (const email of emailsToScrub) {
    if (email.length > 0) {
      scrubbed = scrubbed.replaceAll(email, '<email>');
    }
  }
  for (const uid of uidsToScrub) {
    if (uid.length > 0) {
      scrubbed = scrubbed.replaceAll(uid, '<uid>');
    }
  }
  return scrubbed;
}

async function captureRejectedSignIn(options: {
  auth: SignInSubjectAuth;
  firebaseErrorCtor: abstract new (...args: never[]) => Error;
  emailsToScrub: readonly string[];
  uidsToScrub: readonly string[];
  signOut: (auth: SignInSubjectAuth) => Promise<void>;
  attempt: () => Promise<unknown>;
}): Promise<SignInRejectionShape> {
  try {
    await options.attempt();
    const currentUserRemainsNull = options.auth.currentUser === null;
    if (!currentUserRemainsNull) {
      await options.signOut(options.auth);
    }
    return {
      threw: false,
      errorName: null,
      isFirebaseError: false,
      code: null,
      message: null,
      currentUserRemainsNull,
    };
  } catch (err) {
    if (isTransientAuthCaptureError(err)) {
      throw err;
    }
    const candidate = err as { name?: unknown; code?: unknown; message?: unknown } | null;
    let errorName: string | null = null;
    if (typeof candidate?.name === 'string') {
      errorName = candidate.name;
    }
    let code: string | null = null;
    if (typeof candidate?.code === 'string') {
      code = candidate.code;
    }
    let message: string | null = null;
    if (typeof candidate?.message === 'string') {
      message = scrubMessage(candidate.message, options.emailsToScrub, options.uidsToScrub);
    }
    const currentUserRemainsNull = options.auth.currentUser === null;
    if (!currentUserRemainsNull) {
      await options.signOut(options.auth);
    }
    return {
      threw: true,
      errorName,
      isFirebaseError: err instanceof options.firebaseErrorCtor,
      code,
      message,
      currentUserRemainsNull,
    };
  }
}

function resolveProjectId(
  clientProjectId: string | undefined,
  adminProjectId: string | undefined,
): string {
  if (typeof clientProjectId === 'string' && clientProjectId.trim() !== '') {
    return clientProjectId.trim();
  }
  if (typeof adminProjectId === 'string' && adminProjectId.trim() !== '') {
    return adminProjectId.trim();
  }
  return '<project-id>';
}

/**
 * Observes `signInWithEmailAndPassword` and `signInWithCredential` (with
 * `EmailAuthProvider.credential`) rejections when project-level Email
 * Enumeration Protection is disabled, covering `auth#14a` (unknown email) and
 * `auth#15b` (wrong password, passwordless account, and disabled account).
 */
export async function observeEmailEnumerationProtectionOffSignIn(
  ctx: EmailEnumerationProtectionOffSignInContext,
): Promise<Record<string, unknown>> {
  const emailsToScrub = [
    ctx.unknownEmail,
    ctx.existingEmail,
    ctx.passwordlessEmail,
    ctx.disabledEmail,
  ];
  const uidsToScrub = ctx.uidsToScrub ?? [];

  const capture = (attempt: () => Promise<unknown>): Promise<SignInRejectionShape> =>
    captureRejectedSignIn({
      auth: ctx.auth,
      firebaseErrorCtor: ctx.firebaseErrorCtor,
      emailsToScrub,
      uidsToScrub,
      signOut: ctx.signOut,
      attempt,
    });

  const unknownPassword = await capture(() =>
    ctx.signInWithEmailAndPassword(ctx.auth, ctx.unknownEmail, ctx.validPassword),
  );
  const unknownCredential = await capture(() =>
    ctx.signInWithEmailCredential(ctx.auth, ctx.unknownEmail, ctx.validPassword),
  );

  const wrongPasswordDirect = await capture(() =>
    ctx.signInWithEmailAndPassword(ctx.auth, ctx.existingEmail, ctx.wrongPassword),
  );
  const wrongPasswordCredential = await capture(() =>
    ctx.signInWithEmailCredential(ctx.auth, ctx.existingEmail, ctx.wrongPassword),
  );

  const passwordlessDirect = await capture(() =>
    ctx.signInWithEmailAndPassword(ctx.auth, ctx.passwordlessEmail, ctx.wrongPassword),
  );
  const passwordlessCredential = await capture(() =>
    ctx.signInWithEmailCredential(ctx.auth, ctx.passwordlessEmail, ctx.wrongPassword),
  );

  const disabledDirectRight = await capture(() =>
    ctx.signInWithEmailAndPassword(ctx.auth, ctx.disabledEmail, ctx.validPassword),
  );
  const disabledDirectWrong = await capture(() =>
    ctx.signInWithEmailAndPassword(ctx.auth, ctx.disabledEmail, ctx.wrongPassword),
  );
  const disabledCredentialRight = await capture(() =>
    ctx.signInWithEmailCredential(ctx.auth, ctx.disabledEmail, ctx.validPassword),
  );
  const disabledCredentialWrong = await capture(() =>
    ctx.signInWithEmailCredential(ctx.auth, ctx.disabledEmail, ctx.wrongPassword),
  );

  return {
    unknownEmail: {
      signInWithEmailAndPassword: unknownPassword,
      signInWithCredential: unknownCredential,
    },
    wrongPassword: {
      signInWithEmailAndPassword: wrongPasswordDirect,
      signInWithCredential: wrongPasswordCredential,
    },
    passwordlessAccount: {
      signInWithEmailAndPassword: passwordlessDirect,
      signInWithCredential: passwordlessCredential,
    },
    disabledAccount: {
      signInWithEmailAndPasswordRightPassword: disabledDirectRight,
      signInWithEmailAndPasswordWrongPassword: disabledDirectWrong,
      signInWithCredentialRightPassword: disabledCredentialRight,
      signInWithCredentialWrongPassword: disabledCredentialWrong,
    },
  };
}

export const probe: Probe = {
  rig: 'auth-email-privacy',
  requires: ['web-config', 'admin-auth'],
  oracleTier: 'live-firebase-backend',
  matrixRow: 'auth#14a',
  rowIds: ['auth#14a', 'auth#15b'],
  description:
    'signInWithEmailAndPassword and signInWithCredential (EmailAuthProvider.credential) error codes, messages, and currentUser preservation with project-level Email Enumeration Protection disabled across unknown email, wrong password, passwordless account, and disabled account (right and wrong password).',
  async observe() {
    const { FirebaseError } = await import('firebase/app');
    return withClientAuthProbeSession(
      async ({ adminAuth, auth, authSdk, createProbeUser, nextEmail, nextUid }) => {
        const existingUid = nextUid('eep-off-existing');
        const existingEmail = nextEmail('eep-off-existing');
        const passwordlessUid = nextUid('eep-off-passwordless');
        const passwordlessEmail = nextEmail('eep-off-passwordless');
        const disabledUid = nextUid('eep-off-disabled');
        const disabledEmail = nextEmail('eep-off-disabled');
        const unknownEmail = nextEmail('eep-off-unknown');

        await createProbeUser({
          uid: existingUid,
          email: existingEmail,
          password: PROBE_PASSWORD,
        });
        await createProbeUser({
          uid: passwordlessUid,
          email: passwordlessEmail,
        });
        await createProbeUser({
          uid: disabledUid,
          email: disabledEmail,
          password: PROBE_PASSWORD,
          disabled: true,
        });

        const projectId = resolveProjectId(
          auth.app.options.projectId,
          adminAuth.app.options.projectId,
        );
        const config = createAdminEmailPrivacyConfigClient(adminAuth);

        const observed = await withEmailEnumerationProtectionDisabled(
          {
            projectId,
            config,
            isServingProtectionDisabled: async () => {
              const methods = await authSdk.fetchSignInMethodsForEmail(auth, existingEmail);
              return methods.includes('password');
            },
          },
          () =>
            observeEmailEnumerationProtectionOffSignIn({
              auth,
              firebaseErrorCtor: FirebaseError,
              unknownEmail,
              existingEmail,
              passwordlessEmail,
              disabledEmail,
              validPassword: PROBE_PASSWORD,
              wrongPassword: WRONG_PASSWORD,
              uidsToScrub: [existingUid, passwordlessUid, disabledUid],
              signInWithEmailAndPassword: (inst, email, password) =>
                authSdk.signInWithEmailAndPassword(inst as never, email, password),
              signInWithEmailCredential: (inst, email, password) =>
                authSdk.signInWithCredential(
                  inst as never,
                  authSdk.EmailAuthProvider.credential(email, password),
                ),
              signOut: (inst) => authSdk.signOut(inst as never),
            }),
        );

        return {
          emailPrivacy: {
            enabledDuringCapture: false,
            readinessConfirmedViaSignInMethods: true,
          },
          ...observed,
        };
      },
    );
  },
};
