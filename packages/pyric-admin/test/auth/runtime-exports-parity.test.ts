/**
 * Runtime export, error-class, and nominal-constructor parity against the
 * installed `firebase-admin/auth` (`v14.x`) across local and worker-bridge
 * remote sandbox arms (`auth-admin#14`).
 */
import { afterEach, describe, expect, it } from 'bun:test';
import upstreamAdmin from 'firebase-admin';
import {
  Auth as UpstreamAuth,
  AuthErrorCode as UpstreamAuthErrorCode,
  BaseAuth as UpstreamBaseAuth,
  FirebaseAuthError as UpstreamFirebaseAuthError,
} from 'firebase-admin/auth';
import { initializeSandbox } from 'pyric/sandbox';
import { resolvedAdminVersion } from '../../../conformance/src/package-version.ts';
import pyricAdmin from '../../src/index.js';
import { FirebaseError, PrefixedFirebaseError } from '../../src/app/firebase-error.js';
import { deleteApp, getApps, initializeApp } from '../../src/app/index.js';
import {
  Auth,
  AuthErrorCode,
  BaseAuth,
  FirebaseAuthError,
  getAuth,
  UserInfo,
  UserMetadata,
  UserRecord,
  type AuthErrorCodeInfo,
} from '../../src/auth/index.js';
import { createWorkerBridgeRemoteAuth } from './worker-bridge-helper.js';

afterEach(async () => {
  await Promise.all(getApps().map((app) => deleteApp(app)));
});

/**
 * `AuthErrorCode` entries added in newer `firebase-admin` minor releases that
 * `pyric-admin/auth` mirrors ahead of a locked baseline bump. When the
 * installed `firebase-admin` is older than `since`, each entry is asserted
 * absent upstream (so stale exceptions cannot linger) and exact in
 * `pyric-admin/auth`; at `>= since`, `pyric-admin/auth` must match upstream 1:1.
 */
const FORWARD_COMPAT_AUTH_ERROR_CODES: ReadonlyArray<{
  readonly key: string;
  readonly value: string;
  readonly since: string;
}> = [{ key: 'TOO_MANY_REQUESTS', value: 'too-many-requests', since: '14.7.0' }];

describe('pyric-admin/auth runtime exports against firebase-admin/auth', () => {
  it('matches every AuthErrorCode key and string entry in firebase-admin/auth', () => {
    expect(typeof AuthErrorCode).toBe('object');
    expect(typeof UpstreamAuthErrorCode).toBe('object');
    const adminVersion = resolvedAdminVersion(import.meta.url);
    const activeForwardCompat = FORWARD_COMPAT_AUTH_ERROR_CODES.filter(
      (entry) => Bun.semver.order(adminVersion, entry.since) < 0,
    );

    const upstreamKeys = Object.keys(UpstreamAuthErrorCode).sort();
    const pyricKeys = Object.keys(AuthErrorCode).sort();
    const upstreamMap = UpstreamAuthErrorCode as Record<string, string>;
    const pyricMap = AuthErrorCode as Record<string, string>;

    for (const entry of activeForwardCompat) {
      expect(
        Object.hasOwn(UpstreamAuthErrorCode, entry.key),
        `${entry.key} should be absent in firebase-admin@${adminVersion} (< ${entry.since})`,
      ).toBe(false);
      expect(pyricMap[entry.key]).toBe(entry.value);
    }

    const expectedKeys = [
      ...upstreamKeys,
      ...activeForwardCompat.map((entry) => entry.key),
    ].sort();
    expect(pyricKeys).toEqual(expectedKeys);
    expect(pyricKeys.length).toBe(97);

    for (const key of upstreamKeys) {
      expect(pyricMap[key]).toBe(upstreamMap[key]);
    }
  });

  it('matches FirebaseAuthError constructor, prototype chain, hasCode, and toJSON behavior', () => {
    const UpstreamCtor = UpstreamFirebaseAuthError as unknown as new (
      info: AuthErrorCodeInfo,
      message?: string,
    ) => Error & {
      readonly code: string;
      readonly codePrefix: string;
      hasCode(code: string): boolean;
      toJSON(): Record<string, unknown>;
    };

    const userNotFoundInfo: AuthErrorCodeInfo = {
      code: AuthErrorCode.USER_NOT_FOUND,
      message: 'There is no user record corresponding to the provided identifier.',
    };
    const invalidArgumentInfo: AuthErrorCodeInfo = {
      code: AuthErrorCode.INVALID_ARGUMENT,
      message: 'Invalid argument provided.',
    };
    const userDisabledInfo: AuthErrorCodeInfo = {
      code: AuthErrorCode.USER_DISABLED,
      message: 'The user record is disabled.',
    };

    const uDefault = new UpstreamCtor(userNotFoundInfo);
    const pDefault = new FirebaseAuthError(userNotFoundInfo);

    expect(pDefault).toBeInstanceOf(Error);
    expect(pDefault).toBeInstanceOf(FirebaseError);
    expect(pDefault).toBeInstanceOf(PrefixedFirebaseError);
    expect(pDefault).toBeInstanceOf(FirebaseAuthError);
    expect(pDefault.name).toBe(uDefault.name);
    expect(pDefault.code).toBe(uDefault.code);
    expect(pDefault.codePrefix).toBe(uDefault.codePrefix);
    expect(pDefault.message).toBe(uDefault.message);
    expect(pDefault.hasCode('user-not-found')).toBe(uDefault.hasCode('user-not-found'));
    expect(pDefault.hasCode('auth/user-not-found')).toBe(uDefault.hasCode('auth/user-not-found'));
    expect(pDefault.hasCode('argument-error')).toBe(uDefault.hasCode('argument-error'));
    expect(pDefault.toJSON()).toEqual(uDefault.toJSON());
    expect(Object.keys(pDefault).sort()).toEqual(Object.keys(uDefault).sort());

    const uOverride = new UpstreamCtor(invalidArgumentInfo, 'Custom validation message.');
    const pOverride = new FirebaseAuthError(invalidArgumentInfo, 'Custom validation message.');
    expect(pOverride.code).toBe(uOverride.code);
    expect(pOverride.message).toBe(uOverride.message);
    expect(pOverride.toJSON()).toEqual(uOverride.toJSON());

    const pEmptyOverride = new FirebaseAuthError(userDisabledInfo, '');
    const uEmptyOverride = new UpstreamCtor(userDisabledInfo, '');
    expect(pEmptyOverride.message).toBe(uEmptyOverride.message);

    const tooManyRequestsInfo: AuthErrorCodeInfo = {
      code: AuthErrorCode.TOO_MANY_REQUESTS,
      message: 'The request was rate limited due to too many attempts. Try again later.',
    };
    const uTooMany = new UpstreamCtor(tooManyRequestsInfo);
    const pTooMany = new FirebaseAuthError(tooManyRequestsInfo);
    expect(pTooMany.code).toBe('auth/too-many-requests');
    expect(pTooMany.code).toBe(uTooMany.code);
    expect(pTooMany.hasCode('too-many-requests')).toBe(true);
    expect(pTooMany.hasCode('auth/too-many-requests')).toBe(true);
    expect(pTooMany.toJSON()).toEqual(uTooMany.toJSON());
  });

  it('aligns Auth extends BaseAuth prototype inheritance and removes v8 root admin.auth', () => {
    expect(Object.getPrototypeOf(UpstreamAuth)).toBe(UpstreamBaseAuth);
    expect(Object.getPrototypeOf(Auth)).toBe(BaseAuth);
    expect(Object.getPrototypeOf(Auth.prototype)).toBe(BaseAuth.prototype);

    expect('auth' in upstreamAdmin).toBe(false);
    expect('auth' in pyricAdmin).toBe(false);
  });

  it('returns Auth/BaseAuth handles, UserRecord/UserMetadata/UserInfo instances, and FirebaseAuthError throws across local and remote arms', async () => {
    const localSandbox = initializeSandbox();
    const remoteStack = await createWorkerBridgeRemoteAuth('exports-parity-remote');

    try {
      const localApp = initializeApp({ sandbox: localSandbox }, 'exports-parity-local');
      const arms: ReadonlyArray<{ label: string; auth: Auth }> = [
        { label: 'local', auth: getAuth(localApp) },
        { label: 'remote', auth: remoteStack.auth },
      ];

      for (const { label, auth } of arms) {
        expect(auth instanceof Auth, `${label}: auth instanceof Auth`).toBe(true);
        expect(auth instanceof BaseAuth, `${label}: auth instanceof BaseAuth`).toBe(true);

        const uid = `parity-${label}-u1`;
        const email = `${uid}@example.com`;
        const created = await auth.createUser({
          uid,
          email,
          password: 'secret-password',
          displayName: 'Parity User',
          photoURL: 'https://example.com/avatar.png',
          phoneNumber: '+15555550199',
        });
        await auth.setCustomUserClaims(uid, { role: 'reviewer' });

        const byUid = await auth.getUser(uid);
        const byEmail = await auth.getUserByEmail(email.toUpperCase());
        const updated = await auth.updateUser(uid, { displayName: 'Updated Parity User' });
        const listed = await auth.listUsers(10);
        const listedHit = listed.users.find((entry) => entry.uid === uid);
        expect(listedHit).toBeDefined();
        if (listedHit === undefined) {
          throw new Error(`Expected ${uid} in listUsers on ${label} arm`);
        }

        for (const record of [created, byUid, byEmail, updated, listedHit]) {
          expect(record instanceof UserRecord, `${label}: record instanceof UserRecord`).toBe(true);
          expect(
            record.metadata instanceof UserMetadata,
            `${label}: metadata instanceof UserMetadata`,
          ).toBe(true);
          expect(record.providerData.length).toBeGreaterThan(0);
          for (const info of record.providerData) {
            expect(info instanceof UserInfo, `${label}: providerData entry instanceof UserInfo`).toBe(
              true,
            );
          }
        }

        const json = updated.toJSON();
        expect(json).toMatchObject({
          uid,
          email,
          emailVerified: false,
          displayName: 'Updated Parity User',
          photoURL: 'https://example.com/avatar.png',
          phoneNumber: '+15555550199',
          disabled: false,
          customClaims: { role: 'reviewer' },
          tenantId: null,
        });
        expect(Array.isArray(json.providerData)).toBe(true);

        const syncFailureOps: ReadonlyArray<{ name: string; run: () => unknown }> = [
          { name: 'createCustomToken("")', run: () => auth.createCustomToken('') },
          { name: 'verifyIdToken(123)', run: () => auth.verifyIdToken(123 as never) },
          { name: 'verifySessionCookie(123)', run: () => auth.verifySessionCookie(123 as never) },
          { name: 'getUsers("bad")', run: () => auth.getUsers('bad' as never) },
          { name: 'deleteUsers("bad")', run: () => auth.deleteUsers('bad' as never) },
        ];
        for (const op of syncFailureOps) {
          let caught: unknown;
          try {
            op.run();
          } catch (err) {
            caught = err;
          }
          expect(
            caught instanceof FirebaseAuthError,
            `${label} ${op.name} sync throw instanceof FirebaseAuthError`,
          ).toBe(true);
        }

        const asyncFailureOps: ReadonlyArray<{
          name: string;
          expectedShortCode: string;
          run: () => Promise<unknown>;
        }> = [
          {
            name: 'verifyIdToken("malformed")',
            expectedShortCode: 'argument-error',
            run: () => auth.verifyIdToken('malformed'),
          },
          {
            name: 'createUser(invalid email)',
            expectedShortCode: 'invalid-email',
            run: () => auth.createUser({ uid: `${uid}-bad`, email: 'not-an-email' }),
          },
          {
            name: 'getUser(missing)',
            expectedShortCode: 'user-not-found',
            run: () => auth.getUser(`${uid}-missing`),
          },
          {
            name: 'getUserByEmail(missing)',
            expectedShortCode: 'user-not-found',
            run: () => auth.getUserByEmail(`${uid}-missing@example.com`),
          },
          {
            name: 'deleteUser(missing)',
            expectedShortCode: 'user-not-found',
            run: () => auth.deleteUser(`${uid}-missing`),
          },
          {
            name: 'setCustomUserClaims(reserved)',
            expectedShortCode: 'reserved-claim',
            run: () => auth.setCustomUserClaims(uid, { sub: 'override' }),
          },
          {
            name: 'setCustomUserClaims(too large)',
            expectedShortCode: 'claims-too-large',
            run: () => auth.setCustomUserClaims(uid, { blob: 'x'.repeat(1001) }),
          },
          {
            name: 'updateUser(missing)',
            expectedShortCode: 'user-not-found',
            run: () => auth.updateUser(`${uid}-missing`, { displayName: 'Missing' }),
          },
          {
            name: 'listUsers(0)',
            expectedShortCode: 'argument-error',
            run: () => auth.listUsers(0),
          },
          {
            name: 'revokeRefreshTokens(missing)',
            expectedShortCode: 'user-not-found',
            run: () => auth.revokeRefreshTokens(`${uid}-missing`),
          },
        ];
        for (const op of asyncFailureOps) {
          let caught: unknown;
          try {
            await op.run();
          } catch (err) {
            caught = err;
          }
          expect(
            caught instanceof FirebaseAuthError,
            `${label} ${op.name} rejection instanceof FirebaseAuthError`,
          ).toBe(true);
          if (caught instanceof FirebaseAuthError) {
            expect(caught.hasCode(op.expectedShortCode)).toBe(true);
          }
        }
      }

      let noDefaultAppErr: unknown;
      try {
        getAuth();
      } catch (err) {
        noDefaultAppErr = err;
      }
      expect(noDefaultAppErr instanceof Error).toBe(true);
      expect(noDefaultAppErr instanceof FirebaseAuthError).toBe(false);
      expect(noDefaultAppErr).toMatchObject({ code: 'app/no-app' });
    } finally {
      localSandbox.dispose();
      remoteStack.dispose();
    }
  });
});
