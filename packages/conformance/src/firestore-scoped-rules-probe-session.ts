/**
 * Live run-scoped Firestore rules session for modular `sdk-probes` that mount
 * isolated rules under `__pyric_fs_probe/<runId>` so sibling `/pyric_oracle/*`
 * rules never OR-allow deny cases.
 *
 * Serializes `cloud.firestore` release mutations via `/tmp/pyric-firestore-real.lock`,
 * installs a `SIGINT`/`SIGTERM` restore guard, tracks every opened client app,
 * Firestore handle, and custom-token UID for cleanup in `finally`, and restores
 * plus reads back the prior release through `OracleRulesSession`.
 */
import type { FirebaseApp, FirebaseOptions } from 'firebase/app';
import type { Auth } from 'firebase/auth';
import type { Firestore } from 'firebase/firestore';
import type { Firestore as AdminFirestore } from 'firebase-admin/firestore';
import {
  buildScopedFirestoreRulesTarget,
  firestoreErrorCodeOf,
  seedFirestoreRestDocument,
  waitForFirestoreAuthReady,
  waitForFirestoreRulesReady,
  type ExpectedRestDoubleField,
} from './firestore-scoped-rules-probe-guards.ts';

const FIREBASE_MANAGEMENT_SCOPE = 'https://www.googleapis.com/auth/firebase';
const FIRESTORE_DATASTORE_SCOPE = 'https://www.googleapis.com/auth/datastore';
const FIRESTORE_REAL_LOCK = '/tmp/pyric-firestore-real.lock';

interface ScopedFirestoreClient {
  readonly app: FirebaseApp;
  readonly auth: Auth;
  readonly db: Firestore;
}

interface ScopedFirestoreRulesContext {
  readonly runId: string;
  readonly basePath: string;
  readonly firestoreSdk: typeof import('firebase/firestore');
  readonly FirebaseError: typeof import('firebase/app').FirebaseError;
  readonly adminDb: AdminFirestore;
  uidFor(roleLabel: string): string;
  openClient(label: string): ScopedFirestoreClient;
  openFirestoreApp(label: string, appOptions: FirebaseOptions): Firestore;
  openFirestore(app: FirebaseApp, databaseId?: string): Firestore;
  signInClient(
    client: ScopedFirestoreClient,
    roleLabel: string,
    canaryRelPath?: string,
  ): Promise<string>;
  signOutClient(client: ScopedFirestoreClient, canaryRelPath?: string): Promise<void>;
  waitForReady(targets: ReadonlyArray<{ label: string; db: Firestore }>): Promise<void>;
  seedRestDocument(
    relPath: string,
    fields: Record<string, unknown>,
    expectedDoubles?: readonly ExpectedRestDoubleField[],
  ): Promise<void>;
}

export async function withScopedFirestoreRulesSession(
  options: {
    prefix: string;
    label: string;
    markerFor: (runId: string) => string;
    buildRulesBlock: (runId: string) => string;
  },
  runProbe: (ctx: ScopedFirestoreRulesContext) => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const [
    { FirebaseError, deleteApp, initializeApp },
    { getAuth, onIdTokenChanged, signOut },
    { sanitizeOracleCustomUid, signInOracleClientAuth },
    firestoreSdk,
    adminAppMod,
    { getAuth: getAdminAuth },
    { getFirestore: getAdminFirestore },
    { loadOracleServiceAccount, oracleAccessToken, oracleAppOptions },
    { OracleRulesSession, runWithOracleRulesRestored },
    { installOracleSignalRestoreGuard },
    { resolveProbeWebConfig },
    { acquireRunLock },
  ] = await Promise.all([
    import('firebase/app'),
    import('firebase/auth'),
    import('./oracle-run-auth-session.ts'),
    import('firebase/firestore'),
    import('firebase-admin/app'),
    import('firebase-admin/auth'),
    import('firebase-admin/firestore'),
    import('./oracle-credential.ts'),
    import('./oracle-rules-session.ts'),
    import('./oracle-signal-restore.ts'),
    import('./sdk-probe-runtime.ts'),
    import('./storage-stdlib-real-lock.ts'),
  ]);

  const sa = await loadOracleServiceAccount();
  const webConfig = await resolveProbeWebConfig(sa);
  const runId = `${options.prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const basePath = `__pyric_fs_probe/${runId}`;
  const target = buildScopedFirestoreRulesTarget({
    marker: options.markerFor(runId),
    block: options.buildRulesBlock(runId),
  });

  const releaseLock = acquireRunLock(FIRESTORE_REAL_LOCK);
  const session = new OracleRulesSession({
    projectId: sa.project_id,
    accessToken: () => oracleAccessToken(sa, FIREBASE_MANAGEMENT_SCOPE),
  });
  const detachSignals = installOracleSignalRestoreGuard('[sdk-probes]', () =>
    session.restoreAll(),
  );

  try {
    const adminApp = adminAppMod.initializeApp(
      oracleAppOptions(sa),
      `sdk-probe-${options.prefix}-admin-${runId}`,
    );
    const adminAuth = getAdminAuth(adminApp);
    const adminDb = getAdminFirestore(adminApp);
    const openedDbs = new Set<Firestore>();
    const openedApps = new Set<FirebaseApp>();
    const createdUids = new Set<string>();
    let deployed = false;

    const uidFor = (roleLabel: string): string =>
      sanitizeOracleCustomUid(`sdk-${options.prefix}-${roleLabel}-${runId}`);

    const openFirestore = (app: FirebaseApp, databaseId?: string): Firestore => {
      let db: Firestore;
      if (databaseId === undefined) {
        db = firestoreSdk.getFirestore(app);
      } else {
        db = firestoreSdk.getFirestore(app, databaseId);
      }
      openedDbs.add(db);
      return db;
    };

    const openFirestoreApp = (label: string, appOptions: FirebaseOptions): Firestore => {
      const app = initializeApp(appOptions, `sdk-probe-${options.prefix}-${label}-${runId}`);
      openedApps.add(app);
      return openFirestore(app);
    };

    const openClient = (label: string): ScopedFirestoreClient => {
      const app = initializeApp(
        webConfig as FirebaseOptions,
        `sdk-probe-${options.prefix}-${label}-${runId}`,
      );
      openedApps.add(app);
      const auth = getAuth(app);
      const db = openFirestore(app);
      return { app, auth, db };
    };

    const waitForCanary = async (
      client: ScopedFirestoreClient,
      expectedUid: string | null,
      canaryRelPath: string,
      label: string,
    ): Promise<void> => {
      await waitForFirestoreAuthReady({
        expectedUid,
        label,
        subscribeIdToken: (listener) =>
          onIdTokenChanged(client.auth, (user) => {
            if (user === null) {
              listener(null);
              return;
            }
            listener(user.uid);
          }),
        readCanary: async () => {
          const snap = await firestoreSdk.getDocFromServer(
            firestoreSdk.doc(client.db, `${basePath}/${canaryRelPath}`),
          );
          if (!snap.exists()) {
            throw new Error(`Missing seeded auth canary document '${canaryRelPath}'`);
          }
        },
      });
    };

    return await runWithOracleRulesRestored(session, async () => {
      try {
        await session.deploy(target);
        deployed = true;
        return await runProbe({
          runId,
          basePath,
          firestoreSdk,
          FirebaseError,
          adminDb,
          uidFor,
          openClient,
          openFirestoreApp,
          openFirestore,
          async signInClient(client, roleLabel, canaryRelPath) {
            const uid = uidFor(roleLabel);
            if (client.auth.currentUser?.uid !== uid) {
              createdUids.add(uid);
              await signInOracleClientAuth(client.auth, sa, uid, {
                mintCustomToken: (_account, targetUid) => adminAuth.createCustomToken(targetUid),
              });
            }
            const current = client.auth.currentUser;
            if (!current || current.uid !== uid) {
              throw new Error(`Expected signed-in user '${roleLabel}' (${uid})`);
            }
            await current.getIdToken();
            if (canaryRelPath !== undefined) {
              await waitForCanary(client, uid, canaryRelPath, `${options.label} -> ${roleLabel}`);
            }
            return uid;
          },
          async signOutClient(client, canaryRelPath) {
            if (client.auth.currentUser !== null) {
              await signOut(client.auth);
            }
            if (canaryRelPath !== undefined) {
              await waitForCanary(client, null, canaryRelPath, `${options.label} -> signed-out`);
            }
          },
          async waitForReady(targets) {
            await waitForFirestoreRulesReady({
              label: options.label,
              check: async (round) => {
                for (const entry of targets) {
                  const ref = firestoreSdk.doc(entry.db, `${basePath}/__ready/${entry.label}`);
                  await firestoreSdk.setDoc(ref, { round });
                  await firestoreSdk.getDocFromServer(ref);
                }
              },
            });
          },
          async seedRestDocument(relPath, fields, expectedDoubles) {
            const accessToken = await oracleAccessToken(sa, FIRESTORE_DATASTORE_SCOPE);
            await seedFirestoreRestDocument({
              projectId: sa.project_id,
              documentPath: `${basePath}/${relPath}`,
              accessToken,
              fields,
              expectedDoubles,
            });
          },
        });
      } finally {
        for (const db of openedDbs) {
          await firestoreSdk.terminate(db).catch(() => undefined);
        }
        for (const app of openedApps) {
          await deleteApp(app).catch(() => undefined);
        }
        for (const uid of createdUids) {
          try {
            await adminAuth.deleteUser(uid);
          } catch (err) {
            if (firestoreErrorCodeOf(err) !== 'auth/user-not-found') {
              console.error(`[sdk-probes] warning: failed to delete test user ${uid}: ${String(err)}`);
            }
          }
        }
        if (deployed) {
          try {
            await adminDb.recursiveDelete(adminDb.doc(basePath));
          } catch (err) {
            console.error(`[sdk-probes] warning: failed to delete ${basePath}: ${String(err)}`);
          }
        }
        await adminAppMod.deleteApp(adminApp).catch(() => undefined);
      }
    });
  } finally {
    detachSignals();
    releaseLock();
    if (session.restoredFirestoreOrStorage) {
      console.log('[sdk-probes] Firestore rules restored and verified');
    }
  }
}
