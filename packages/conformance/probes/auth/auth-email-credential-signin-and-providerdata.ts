import type { Probe } from '../../rigs/types.ts';
import { withClientAuthProbeSession } from '../../src/auth-user-probe-session.ts';

const PROBE_PASSWORD = 'ProbePassword!123';

interface ProviderDataProbeEntry {
  readonly providerId: string;
  readonly email?: string | null;
}

interface ProviderDataProbeUser {
  readonly uid: string;
  readonly isAnonymous: boolean;
  readonly providerData: readonly ProviderDataProbeEntry[];
}

interface ProviderDataProbeUserCredential<TUser extends ProviderDataProbeUser> {
  readonly user: TUser;
  readonly operationType?: string;
}

export interface EmailCredentialSigninAndProviderDataContext<
  TUser extends ProviderDataProbeUser,
  TCredential,
> {
  nextUid(label: string): string;
  nextEmail(label: string): string;
  trackUid(uid: string): string;
  createCustomToken(uid: string): Promise<string>;
  signInWithCustomToken(customToken: string): Promise<ProviderDataProbeUserCredential<TUser>>;
  signInAnonymously(): Promise<ProviderDataProbeUserCredential<TUser>>;
  createEmailCredential(email: string, password: string): TCredential;
  linkWithCredential(
    user: TUser,
    credential: TCredential,
  ): Promise<ProviderDataProbeUserCredential<TUser>>;
  signInWithCredential(credential: TCredential): Promise<ProviderDataProbeUserCredential<TUser>>;
  signOut(): Promise<void>;
  unlink(user: TUser, providerId: string): Promise<TUser>;
  reload(user: TUser): Promise<void>;
}

/**
 * Observes custom-token birth `providerData` (auth#182) and then exercises the
 * `EmailAuthProvider.credential` link -> signInWithCredential -> unlink -> reload
 * lifecycle (auth#180, auth#182) on a fresh anonymous user.
 *
 * With Email Enumeration Protection enabled, Firebase Auth rejects
 * `linkWithCredential` with an unverified `EmailAuthProvider.credential` on a
 * non-anonymous custom-token account with `auth/operation-not-allowed`
 * ("Please verify the new email before changing email."), while still allowing
 * the anonymous-account upgrade flow (auth#160).
 */
export async function observeEmailCredentialSigninAndProviderData<
  TUser extends ProviderDataProbeUser,
  TCredential,
>(
  ctx: EmailCredentialSigninAndProviderDataContext<TUser, TCredential>,
): Promise<Record<string, unknown>> {
  const customUid = ctx.trackUid(ctx.nextUid('provdata-custom'));
  const customToken = await ctx.createCustomToken(customUid);

  const initialCred = await ctx.signInWithCustomToken(customToken);
  const initialProviderIds = initialCred.user.providerData.map((item) => item.providerId);
  const initialIsAnonymous = initialCred.user.isAnonymous;

  await ctx.signOut();

  const anonCred = await ctx.signInAnonymously();
  const anonUid = ctx.trackUid(anonCred.user.uid);
  const email = ctx.nextEmail('provdata');

  const emailCred = ctx.createEmailCredential(email, PROBE_PASSWORD);
  const linkedCred = await ctx.linkWithCredential(anonCred.user, emailCred);
  const afterLinkProviderIds = linkedCred.user.providerData.map((item) => item.providerId);
  const linkedPasswordEntry = linkedCred.user.providerData.find(
    (item) => item.providerId === 'password',
  );
  const linkedEmailMatches = linkedPasswordEntry?.email === email;
  const uidPreservedOnLink = linkedCred.user.uid === anonUid;

  await ctx.signOut();

  const freshEmailCred = ctx.createEmailCredential(email, PROBE_PASSWORD);
  const credSignIn = await ctx.signInWithCredential(freshEmailCred);
  const signInWithEmailCredentialSucceeded = credSignIn.operationType === 'signIn';
  const sameUidAfterCredentialSignIn = credSignIn.user.uid === anonUid;
  const afterCredentialSignInProviderIds = credSignIn.user.providerData.map(
    (item) => item.providerId,
  );

  const unlinkedUser = await ctx.unlink(credSignIn.user, 'password');
  const afterUnlinkProviderIds = unlinkedUser.providerData.map((item) => item.providerId);
  const remainsNonAnonymousAfterUnlink = unlinkedUser.isAnonymous === false;

  await ctx.reload(unlinkedUser);
  const afterReloadProviderIds = unlinkedUser.providerData.map((item) => item.providerId);

  return {
    initialProviderIds,
    initialIsAnonymous,
    afterLinkProviderIds,
    linkedEmailMatches,
    uidPreservedOnLink,
    signInWithEmailCredentialSucceeded,
    sameUidAfterCredentialSignIn,
    afterCredentialSignInProviderIds,
    afterUnlinkProviderIds,
    remainsNonAnonymousAfterUnlink,
    afterReloadProviderIds,
  };
}

export const probe: Probe = {
  rig: 'sdk-probes',
  requires: ['web-config', 'admin-auth'],
  matrixRow: 'auth#182',
  rowIds: ['auth#180', 'auth#182'],
  description:
    'User.providerData reflects linked providers accurately (empty on custom-token birth, populated on linkWithCredential, preserved across signInWithCredential with EmailAuthProvider.credential, and emptied on unlink without re-anonymizing).',
  async observe() {
    return withClientAuthProbeSession(
      async ({ adminAuth, auth, authSdk, nextEmail, nextUid, trackUid }) =>
        observeEmailCredentialSigninAndProviderData({
          nextUid,
          nextEmail,
          trackUid,
          createCustomToken: (uid) => adminAuth.createCustomToken(uid),
          signInWithCustomToken: (customToken) =>
            authSdk.signInWithCustomToken(auth, customToken),
          signInAnonymously: () => authSdk.signInAnonymously(auth),
          createEmailCredential: (email, password) =>
            authSdk.EmailAuthProvider.credential(email, password),
          linkWithCredential: (user, credential) =>
            authSdk.linkWithCredential(user, credential),
          signInWithCredential: (credential) =>
            authSdk.signInWithCredential(auth, credential),
          signOut: () => authSdk.signOut(auth),
          unlink: (user, providerId) => authSdk.unlink(user, providerId),
          reload: (user) => authSdk.reload(user),
        }),
    );
  },
};
