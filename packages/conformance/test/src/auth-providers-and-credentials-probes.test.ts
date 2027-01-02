import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { deleteApp, FirebaseError } from 'pyric/app';
import { createAppForSandbox } from 'pyric/app/internal';
import * as pyricAuth from 'pyric/auth';
import { initializeSandbox } from 'pyric/sandbox';
import { createProvidersAdminSession } from '../../src/auth-providers-and-credentials-replay.ts';
import {
  loadModularProbes,
  printModularProbePreview,
  selectModularProbes,
} from '../../src/sdk-probes.ts';
import { probe as credentialFactoriesProbe } from '../../probes/auth/auth-credential-factories-and-json-roundtrip.ts';
import {
  observeEmailCredentialSigninAndProviderData,
  probe as emailCredAndProviderDataProbe,
  type EmailCredentialSigninAndProviderDataContext,
} from '../../probes/auth/auth-email-credential-signin-and-providerdata.ts';
import { probe as providerClassesProbe } from '../../probes/auth/auth-provider-classes-and-saml-guard.ts';

const AUTH_PROVIDER_CREDENTIAL_PROBE_IDS = [
  'auth-credential-factories-and-json-roundtrip',
  'auth-email-credential-signin-and-providerdata',
  'auth-provider-classes-and-saml-guard',
] as const;

describe('Auth provider classes, credentials, and providerData linked probes (sdk-probes)', () => {
  test('registers all 3 Auth provider/credential probes with linked rowIds', async () => {
    const loaded = await loadModularProbes('sdk-probes');
    const loadedIds = loaded.map((entry) => entry.id);
    for (const id of AUTH_PROVIDER_CREDENTIAL_PROBE_IDS) {
      expect(loadedIds).toContain(id);
    }

    expect(providerClassesProbe.rig).toBe('sdk-probes');
    expect(providerClassesProbe.pendingRowLink).toBeUndefined();
    expect(providerClassesProbe.matrixRow).toBe('auth#50');
    expect(providerClassesProbe.rowIds).toEqual(['auth#50', 'auth#52', 'auth#181']);
    expect(providerClassesProbe.requires).toEqual([]);

    expect(credentialFactoriesProbe.rig).toBe('sdk-probes');
    expect(credentialFactoriesProbe.pendingRowLink).toBeUndefined();
    expect(credentialFactoriesProbe.matrixRow).toBe('auth#51');
    expect(credentialFactoriesProbe.rowIds).toEqual(['auth#51', 'auth#180', 'auth#181']);
    expect(credentialFactoriesProbe.requires).toEqual([]);

    expect(emailCredAndProviderDataProbe.rig).toBe('sdk-probes');
    expect(emailCredAndProviderDataProbe.pendingRowLink).toBeUndefined();
    expect(emailCredAndProviderDataProbe.matrixRow).toBe('auth#182');
    expect(emailCredAndProviderDataProbe.rowIds).toEqual(['auth#180', 'auth#182']);
    expect(emailCredAndProviderDataProbe.requires).toEqual(['web-config', 'admin-auth']);

    const unfilteredIds = new Set(
      selectModularProbes(loaded, [], 'sdk-probes', {
        includeUncapturedStaged: false,
      }).map((entry) => entry.id),
    );
    for (const id of AUTH_PROVIDER_CREDENTIAL_PROBE_IDS) {
      expect(unfilteredIds.has(id)).toBe(true);
    }

    const lines: string[] = [];
    printModularProbePreview({
      rig: 'sdk-probes',
      scriptPath: 'packages/conformance/src/sdk-probes.ts',
      probes: loaded,
      log: (line) => lines.push(line),
    });
    expect(
      lines.some((line) => line.includes('auth-provider-classes-and-saml-guard')),
    ).toBe(true);
  });

  test('pure SDK provider and credential probes produce identical deterministic observations across runs', async () => {
    const providerRun1 = await providerClassesProbe.observe();
    const providerRun2 = await providerClassesProbe.observe();
    expect(providerRun1).toEqual(providerRun2);

    const credRun1 = await credentialFactoriesProbe.observe();
    const credRun2 = await credentialFactoriesProbe.observe();
    expect(credRun1).toEqual(credRun2);
  });

  test('email credential and providerData probe checks custom-token birth then upgrades an anonymous user under EEP', async () => {
    const committed = JSON.parse(
      readFileSync(
        new URL(
          '../../observations/auth/auth-email-credential-signin-and-providerdata.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as { behavior: Record<string, unknown> };

    const sandbox = initializeSandbox();
    const projectId = 'demo-auth-provdata-probe';
    const app = createAppForSandbox(
      sandbox,
      { projectId, apiKey: 'demo-auth-provdata-key' },
      'auth-provdata-probe-eep',
    );
    const auth = pyricAuth.getAuth(app);
    const { adminAuth, cleanup: adminCleanup } = createProvidersAdminSession(
      sandbox,
      projectId,
      'provdata-probe',
    );

    const trackedUids: string[] = [];
    const steps: string[] = [];
    const linkedTargets: Array<{ uid: string; wasAnonymous: boolean }> = [];
    let customUid = '';
    let anonUid = '';
    let seq = 0;

    type ProbePyricUser = pyricAuth.User & {
      readonly providerData: NonNullable<pyricAuth.User['providerData']>;
    };
    const requireProviderData = (user: pyricAuth.User): ProbePyricUser => {
      if (!Array.isArray(user.providerData)) {
        throw new Error('Expected pyric/auth User.providerData array');
      }
      return user as ProbePyricUser;
    };

    const ctx: EmailCredentialSigninAndProviderDataContext<
      ProbePyricUser,
      pyricAuth.AuthCredential
    > = {
      nextUid: (label) => {
        seq += 1;
        return `probe-${label}-${seq}`;
      },
      nextEmail: (label) => {
        seq += 1;
        return `probe-${label}-${seq}@example.com`;
      },
      trackUid: (uid) => {
        trackedUids.push(uid);
        return uid;
      },
      createCustomToken: (uid) => {
        customUid = uid;
        return adminAuth.createCustomToken(uid);
      },
      signInWithCustomToken: async (customToken) => {
        steps.push('signInWithCustomToken');
        const cred = await pyricAuth.signInWithCustomToken(auth, customToken);
        return { user: requireProviderData(cred.user), operationType: cred.operationType };
      },
      signInAnonymously: async () => {
        steps.push('signInAnonymously');
        const cred = await pyricAuth.signInAnonymously(auth);
        anonUid = cred.user.uid;
        return { user: requireProviderData(cred.user), operationType: cred.operationType };
      },
      createEmailCredential: (email, password) =>
        pyricAuth.EmailAuthProvider.credential(email, password),
      linkWithCredential: async (user, credential) => {
        steps.push('linkWithCredential');
        linkedTargets.push({ uid: user.uid, wasAnonymous: user.isAnonymous });
        if (!user.isAnonymous) {
          throw new FirebaseError(
            'auth/operation-not-allowed',
            'Firebase: Please verify the new email before changing email. (auth/operation-not-allowed).',
          );
        }
        const cred = await pyricAuth.linkWithCredential(user, credential);
        return { user: requireProviderData(cred.user), operationType: cred.operationType };
      },
      signInWithCredential: async (credential) => {
        steps.push('signInWithCredential');
        const cred = await pyricAuth.signInWithCredential(auth, credential);
        return { user: requireProviderData(cred.user), operationType: cred.operationType };
      },
      signOut: async () => {
        steps.push('signOut');
        return pyricAuth.signOut(auth);
      },
      unlink: async (user, providerId) => {
        steps.push('unlink');
        return requireProviderData(await pyricAuth.unlink(user, providerId));
      },
      reload: async (user) => {
        steps.push('reload');
        return pyricAuth.reload(user);
      },
    };

    try {
      const observed = await observeEmailCredentialSigninAndProviderData(ctx);
      expect(observed).toEqual(committed.behavior);
      expect(customUid.length).toBeGreaterThan(0);
      expect(anonUid.length).toBeGreaterThan(0);
      expect(anonUid).not.toBe(customUid);
      expect(trackedUids).toEqual([customUid, anonUid]);
      expect(linkedTargets).toEqual([{ uid: anonUid, wasAnonymous: true }]);
      expect(steps).toEqual([
        'signInWithCustomToken',
        'signOut',
        'signInAnonymously',
        'linkWithCredential',
        'signOut',
        'signInWithCredential',
        'unlink',
        'reload',
      ]);
    } finally {
      await deleteApp(app).catch(() => undefined);
      await adminCleanup();
      sandbox.dispose();
    }
  });

  test('email credential and providerData probe tracks both UIDs before propagating linkWithCredential errors', async () => {
    const trackedUids: string[] = [];
    const linkFailure = new FirebaseError(
      'auth/operation-not-allowed',
      'Firebase: Error (auth/operation-not-allowed).',
    );

    const ctx: EmailCredentialSigninAndProviderDataContext<
      { uid: string; isAnonymous: boolean; providerData: Array<{ providerId: string }> },
      { email: string; password: string }
    > = {
      nextUid: (label) => `uid-${label}`,
      nextEmail: (label) => `${label}@example.com`,
      trackUid: (uid) => {
        trackedUids.push(uid);
        return uid;
      },
      createCustomToken: async (uid) => `token-${uid}`,
      signInWithCustomToken: async () => ({
        user: { uid: 'uid-provdata-custom', isAnonymous: false, providerData: [] },
      }),
      signInAnonymously: async () => ({
        user: { uid: 'uid-anon-1', isAnonymous: true, providerData: [] },
      }),
      createEmailCredential: (email, password) => ({ email, password }),
      linkWithCredential: async () => {
        throw linkFailure;
      },
      signInWithCredential: async () => {
        throw new Error('unexpected signInWithCredential');
      },
      signOut: async () => undefined,
      unlink: async () => {
        throw new Error('unexpected unlink');
      },
      reload: async () => {
        throw new Error('unexpected reload');
      },
    };

    await expect(observeEmailCredentialSigninAndProviderData(ctx)).rejects.toBe(linkFailure);
    expect(trackedUids).toEqual(['uid-provdata-custom', 'uid-anon-1']);
  });
});
