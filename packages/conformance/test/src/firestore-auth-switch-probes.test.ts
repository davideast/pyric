import { describe, expect, test } from 'bun:test';
import {
  FirebaseError as UpstreamFirebaseError,
  deleteApp as deleteUpstreamApp,
  initializeApp as initializeUpstreamApp,
} from 'firebase/app';
import {
  doc as upstreamDoc,
  getFirestore as getUpstreamFirestore,
  terminate as terminateUpstreamFirestore,
  writeBatch as upstreamWriteBatch,
} from 'firebase/firestore';
import { FirebaseError as PyricFirebaseError } from 'pyric/app';
import {
  addDoc,
  collection,
  doc,
  getDoc,
  getDocs,
  getFirestore,
  onSnapshot,
  runTransaction,
  setDoc,
  updateDoc,
  writeBatch,
  type DocumentSnapshot,
  type QuerySnapshot,
} from 'pyric/firestore';
import { initializeSandbox } from 'pyric/sandbox';
import { setRules, snapshotDocuments } from 'pyric/sandbox/firestore';
import {
  buildAuthSwitchRefsAndListenersRulesBlock,
  observeFirestoreAuthSwitchRefsAndListeners,
  type AuthSwitchRefsAndListenersSubject,
} from '../../probes/firestore/firestore-auth-switch-refs-and-listeners.ts';
import {
  buildAuthSwitchTransactionAndBatchRulesBlock,
  observeFirestoreAuthSwitchTransactionAndBatch,
  observeWriteBatchCrossInstanceRefusals,
  type AuthSwitchTransactionAndBatchSubject,
  type WriteBatchCrossInstanceSubject,
} from '../../probes/firestore/firestore-auth-switch-transaction-and-batch.ts';
import { FirestoreQueryTimeoutError } from '../../src/firestore-probe-outcomes.ts';
import {
  buildScopedFirestoreRulesTarget,
  captureFirestoreOutcome,
  firestoreErrorCodeOf,
} from '../../src/firestore-scoped-rules-probe-guards.ts';

const EXPECTED_REFUSAL = {
  threw: true,
  threwSynchronously: true,
  code: 'invalid-argument',
  errorName: 'FirebaseError',
  isFirebaseError: true,
  message: 'Provided document reference is from a different Firestore instance.',
};

function codedError(code: string): Error & { code: string } {
  const err = new Error(code) as Error & { code: string };
  err.code = code;
  return err;
}

function buildTxBatchSandboxFixture(runId: string) {
  const basePath = `__pyric_fs_probe/${runId}`;
  const target = buildScopedFirestoreRulesTarget({
    marker: `@pyric/oracle-auth-tx-batch-${runId}`,
    block: buildAuthSwitchTransactionAndBatchRulesBlock(runId),
  });
  const primarySb = initializeSandbox({ projectId: 'demo-atb' });
  const secondarySb = initializeSandbox({ projectId: 'demo-atb' });
  const foreignSb = initializeSandbox({ projectId: 'demo-foreign-project' });
  expect(setRules(primarySb, target.freshRules).parseError).toBeUndefined();
  expect(setRules(secondarySb, target.freshRules).parseError).toBeUndefined();
  const primaryDb = getFirestore(primarySb);
  const primaryNamedDb = getFirestore(primarySb, 'other-db');
  const secondaryDb = getFirestore(secondarySb);
  const foreignDb = getFirestore(foreignSb);

  const subject: AuthSwitchTransactionAndBatchSubject<ReturnType<typeof doc>> = {
    aliceUid: 'alice-uid',
    bobUid: 'bob-uid',
    async seedAdminDoc(relPath, data) {
      primarySb.admin.setDocument(`${basePath}/${relPath}`, data);
    },
    async readPrimaryAdminDoc(relPath) {
      return snapshotDocuments(primarySb)[`${basePath}/${relPath}`] as
        | Record<string, unknown>
        | undefined;
    },
    async readSecondaryAdminDoc(relPath) {
      return snapshotDocuments(secondarySb)[`${basePath}/${relPath}`] as
        | Record<string, unknown>
        | undefined;
    },
    async signInPrimaryAs(role) {
      primarySb.currentUser = { uid: `${role}-uid` };
    },
    async signOutPrimary() {
      primarySb.currentUser = null;
    },
    async signInSecondaryAs(role) {
      secondarySb.currentUser = { uid: `${role}-uid` };
    },
    primaryDocRef: (relPath) => doc(primaryDb, `${basePath}/${relPath}`),
    otherAppSameProjectRef: (relPath) => doc(secondaryDb, `${basePath}/${relPath}`),
    sameAppNamedDatabaseRef: (relPath) => doc(primaryNamedDb, `${basePath}/${relPath}`),
    otherAppDifferentProjectRef: (relPath) => doc(foreignDb, `${basePath}/${relPath}`),
    createPrimaryBatch: () => writeBatch(primaryDb),
    createSecondaryBatch: () => writeBatch(secondaryDb),
    isFirebaseError: (err) => err instanceof PyricFirebaseError,
    async runPrimaryTransaction(updateFn) {
      await runTransaction(
        primaryDb,
        async (tx) => {
          await updateFn({
            async get(ref) {
              const snap = await tx.get(ref);
              return snap.data() as Record<string, unknown> | undefined;
            },
            update(ref, data) {
              return tx.update(ref, data);
            },
          });
        },
        { maxAttempts: 1 },
      );
    },
  };

  return {
    primaryDb,
    subject,
    dispose() {
      primarySb.dispose();
      secondarySb.dispose();
      foreignSb.dispose();
    },
  };
}

describe('staged Firestore auth-switch probe observers', () => {
  test('runs held-refs and listeners observer against pyric/firestore and fails closed on bad streams', async () => {
    const runId = 'local_arl';
    const basePath = `__pyric_fs_probe/${runId}`;
    const sandbox = initializeSandbox({ projectId: 'demo-arl' });
    try {
      const target = buildScopedFirestoreRulesTarget({
        marker: `@pyric/oracle-auth-refs-listeners-${runId}`,
        block: buildAuthSwitchRefsAndListenersRulesBlock(runId),
      });
      expect(setRules(sandbox, target.freshRules).parseError).toBeUndefined();

      const db = getFirestore(sandbox);
      const subject: AuthSwitchRefsAndListenersSubject<
        ReturnType<typeof doc>,
        ReturnType<typeof collection>
      > = {
        aliceUid: 'alice-uid',
        bobUid: 'bob-uid',
        async seedAdminDoc(relPath, data) {
          sandbox.admin.setDocument(`${basePath}/${relPath}`, data);
        },
        async readAdminDoc(relPath) {
          return snapshotDocuments(sandbox)[`${basePath}/${relPath}`] as
            | Record<string, unknown>
            | undefined;
        },
        async countAdminCollection(relPath) {
          const prefix = `${basePath}/${relPath}/`;
          return Object.keys(snapshotDocuments(sandbox)).filter((key) => {
            if (!key.startsWith(prefix)) return false;
            return !key.slice(prefix.length).includes('/');
          }).length;
        },
        async signInAs(role) {
          sandbox.currentUser = { uid: `${role}-uid` };
        },
        async signOut() {
          sandbox.currentUser = null;
        },
        docRef: (relPath) => doc(db, `${basePath}/${relPath}`),
        collectionRef: (relPath) => collection(db, `${basePath}/${relPath}`),
        docFromCollection: (coll, id) => doc(coll, id),
        getDocOutcome: (ref, label) =>
          captureFirestoreOutcome(() => getDoc(ref), { label, timeoutMs: 2_000 }),
        setDocOutcome: (ref, data, label) =>
          captureFirestoreOutcome(() => setDoc(ref, data), { label, timeoutMs: 2_000 }),
        updateDocOutcome: (ref, data, label) =>
          captureFirestoreOutcome(() => updateDoc(ref, data), { label, timeoutMs: 2_000 }),
        async getDocsOutcome(coll) {
          try {
            const snap = (await getDocs(coll)) as QuerySnapshot;
            return { ok: true, ids: snap.docs.map((item) => item.id).sort() };
          } catch (err) {
            return { ok: false, code: firestoreErrorCodeOf(err) };
          }
        },
        addDocOutcome: (coll, data, label) =>
          captureFirestoreOutcome(() => addDoc(coll, data), { label, timeoutMs: 2_000 }),
        subscribeDoc: (relPath, onNext, onError) =>
          onSnapshot(
            doc(db, `${basePath}/${relPath}`),
            (snap) =>
              onNext((snap as DocumentSnapshot).data() as Record<string, unknown> | undefined),
            (err) => onError(firestoreErrorCodeOf(err)),
          ),
        subscribeCollection: (relPath, onNext, onError) =>
          onSnapshot(
            collection(db, `${basePath}/${relPath}`),
            (snap) => onNext((snap as QuerySnapshot).docs.map((item) => item.id).sort()),
            (err) => onError(firestoreErrorCodeOf(err)),
          ),
      };

      const observed = await observeFirestoreAuthSwitchRefsAndListeners(subject, {
        waitTimeoutMs: 1_000,
        quietWaitMs: 40,
      });
      expect(observed).toEqual({
        heldRefs: {
          asAlice: {
            readOwnDoc: 'allowed',
            readBobDoc: 'error:permission-denied',
            writeBobDoc: 'error:permission-denied',
            listOwnColl: { ok: true, ids: ['a1'] },
            listBobColl: { ok: false, code: 'permission-denied' },
            writeAnonDoc: 'error:permission-denied',
          },
          asBob: {
            readHeldAliceDoc: 'error:permission-denied',
            writeHeldAliceDoc: 'error:permission-denied',
            updateHeldAliceDoc: 'error:permission-denied',
            readHeldBobDoc: 'allowed',
            writeHeldBobDoc: 'allowed',
            listHeldAliceColl: { ok: false, code: 'permission-denied' },
            listHeldBobColl: { ok: true, ids: ['b1'] },
            writeHeldBobChildDoc: 'allowed',
            addToHeldBobColl: 'allowed',
            addToHeldAliceColl: 'error:permission-denied',
          },
          asSignedOut: {
            readHeldBobDoc: 'error:permission-denied',
            listHeldBobColl: { ok: false, code: 'permission-denied' },
            writeHeldAnonDoc: 'allowed',
            readHeldAnonDoc: 'allowed',
          },
          storedAfter: {
            aliceDocStep: 0,
            bobDocStep: 1,
            anonDocStep: 1,
            aliceCollCount: 1,
            bobCollCount: 3,
          },
        },
        listeners: {
          ownerDocListener: {
            errorCodeAfterBobSwitch: 'permission-denied',
            countsAfterBobWrite: [0],
            revivedAfterReturnToAlice: false,
            finalCounts: [0],
          },
          ownerCollectionListener: {
            errorCodeAfterBobSwitch: 'permission-denied',
            snapshotsAfterBobWrite: [['w1']],
            revivedAfterReturnToAlice: false,
            finalSnapshots: [['w1']],
          },
          sharedAuthDocListener: {
            errorCodeAfterBobSwitch: null,
            stepsAfterBobWrite: [0, 1],
            errorCodeAfterSignOut: 'permission-denied',
            stepsAfterSignOutWrite: [0, 1],
          },
        },
      });

      const stalled: typeof subject = {
        ...subject,
        subscribeDoc: (relPath, onNext, onError) => {
          if (relPath === 'public/heartbeat') return () => undefined;
          return subject.subscribeDoc(relPath, onNext, onError);
        },
      };
      await expect(
        observeFirestoreAuthSwitchRefsAndListeners(stalled, { waitTimeoutMs: 40, quietWaitMs: 10 }),
      ).rejects.toBeInstanceOf(FirestoreQueryTimeoutError);

      const transientListener: typeof subject = {
        ...subject,
        subscribeDoc: (relPath, onNext, onError) => {
          if (relPath === 'users/alice-uid/docs/watched') {
            return subject.subscribeDoc(relPath, onNext, () => onError('unavailable'));
          }
          return subject.subscribeDoc(relPath, onNext, onError);
        },
      };
      await expect(
        observeFirestoreAuthSwitchRefsAndListeners(transientListener, {
          waitTimeoutMs: 1_000,
          quietWaitMs: 10,
        }),
      ).rejects.toThrow(/non-recordable error 'unavailable'/);
    } finally {
      sandbox.dispose();
    }
  });

  test('matches offline firebase/firestore cross-instance writeBatch refusals and runs tx/batch observer', async () => {
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const appA = initializeUpstreamApp({ projectId: 'demo-a' }, `wb-a-${suffix}`);
    const appB = initializeUpstreamApp({ projectId: 'demo-a' }, `wb-b-${suffix}`);
    const appC = initializeUpstreamApp({ projectId: 'demo-b' }, `wb-c-${suffix}`);
    const dbA = getUpstreamFirestore(appA);
    const dbANamed = getUpstreamFirestore(appA, 'other-db');
    const dbB = getUpstreamFirestore(appB);
    const dbC = getUpstreamFirestore(appC);
    let upstreamRefusals: Record<string, unknown>;
    try {
      const upstreamSubject: WriteBatchCrossInstanceSubject<ReturnType<typeof upstreamDoc>> = {
        createPrimaryBatch: () => upstreamWriteBatch(dbA),
        otherAppSameProjectRef: (relPath) => upstreamDoc(dbB, relPath),
        sameAppNamedDatabaseRef: (relPath) => upstreamDoc(dbANamed, relPath),
        otherAppDifferentProjectRef: (relPath) => upstreamDoc(dbC, relPath),
        isFirebaseError: (err) => err instanceof UpstreamFirebaseError,
      };
      upstreamRefusals = observeWriteBatchCrossInstanceRefusals(upstreamSubject);
    } finally {
      await Promise.all([
        terminateUpstreamFirestore(dbA),
        terminateUpstreamFirestore(dbANamed),
        terminateUpstreamFirestore(dbB),
        terminateUpstreamFirestore(dbC),
      ]);
      await Promise.all([deleteUpstreamApp(appA), deleteUpstreamApp(appB), deleteUpstreamApp(appC)]);
    }

    const expectedOps = { set: EXPECTED_REFUSAL, update: EXPECTED_REFUSAL, delete: EXPECTED_REFUSAL };
    const expectedRefusals = {
      otherAppSameProject: expectedOps,
      sameAppNamedDatabase: expectedOps,
      otherAppDifferentProject: expectedOps,
    };
    expect(upstreamRefusals).toEqual(expectedRefusals);

    const fixture = buildTxBatchSandboxFixture('local_atb');
    try {
      const observed = await observeFirestoreAuthSwitchTransactionAndBatch(fixture.subject, {
        transactionTimeoutMs: 2_000,
      });
      // Current in-page pyric/firestore freezes identity at runTransaction and writeBatch start.
      expect(observed).toEqual({
        transactionAcrossAuthSwitch: {
          sameUserControl: { attempts: 1, readOutcome: 'allowed', transactionOutcome: 'allowed', finalCount: 1 },
          switchBeforeReadAlice: { attempts: 1, readOutcome: 'allowed', transactionOutcome: 'allowed', finalCount: 1 },
          switchBeforeReadBob: {
            attempts: 1,
            readOutcome: 'error:permission-denied',
            transactionOutcome: 'error:permission-denied',
            finalCount: 0,
          },
          switchAfterReadBeforeCommitAlice: {
            attempts: 1,
            readOutcome: 'allowed',
            transactionOutcome: 'allowed',
            finalCount: 1,
          },
          signOutBeforeReadAlice: { attempts: 1, readOutcome: 'allowed', transactionOutcome: 'allowed', finalCount: 1 },
        },
        writeBatchCrossInstance: {
          refusals: expectedRefusals,
          recoveryAndCrossAppIsolation: {
            foreignSetRefusal: EXPECTED_REFUSAL,
            recoveryCommitOutcome: 'allowed',
            ownDocTag: 'from-primary',
            foreignDocExists: false,
            primaryBatchToBobWhileSecondaryIsBob: {
              commitOutcome: 'error:permission-denied',
              storedTag: null,
            },
            secondaryBatchToBob: { commitOutcome: 'allowed', storedTag: 'from-secondary' },
          },
        },
        writeBatchAcrossAuthSwitch: {
          queuedAsAliceForAliceCommittedAsBob: { commitOutcome: 'allowed', storedTag: 'alice-queued' },
          queuedAsAliceForBobCommittedAsBob: { commitOutcome: 'error:permission-denied', storedTag: null },
          queuedAsAliceForAliceCommittedSignedOut: { commitOutcome: 'allowed', storedTag: 'alice-queued' },
          constructedAsAliceQueuedAndCommittedAsBob: { commitOutcome: 'error:permission-denied', storedTag: null },
        },
      });
    } finally {
      fixture.dispose();
    }
  });

  test('records per-RPC transaction re-auth and rethrows auth-switch and transient errors', async () => {
    const fixture = buildTxBatchSandboxFixture('local_atb_per_rpc');
    try {
      const perRpcSubject: typeof fixture.subject = {
        ...fixture.subject,
        async runPrimaryTransaction(updateFn) {
          const pending: Array<{ ref: ReturnType<typeof doc>; data: Record<string, unknown> }> = [];
          await updateFn({
            async get(ref) {
              const snap = await getDoc(ref);
              return snap.data() as Record<string, unknown> | undefined;
            },
            update(ref, data) {
              pending.push({ ref, data });
              return undefined;
            },
          });
          for (const item of pending) {
            await updateDoc(item.ref, item.data);
          }
        },
      };

      const observed = await observeFirestoreAuthSwitchTransactionAndBatch(perRpcSubject, {
        transactionTimeoutMs: 2_000,
      });
      expect(observed.transactionAcrossAuthSwitch).toEqual({
        sameUserControl: { attempts: 1, readOutcome: 'allowed', transactionOutcome: 'allowed', finalCount: 1 },
        switchBeforeReadAlice: {
          attempts: 1,
          readOutcome: 'error:permission-denied',
          transactionOutcome: 'error:permission-denied',
          finalCount: 0,
        },
        switchBeforeReadBob: { attempts: 1, readOutcome: 'allowed', transactionOutcome: 'allowed', finalCount: 1 },
        switchAfterReadBeforeCommitAlice: {
          attempts: 1,
          readOutcome: 'allowed',
          transactionOutcome: 'error:permission-denied',
          finalCount: 0,
        },
        signOutBeforeReadAlice: {
          attempts: 1,
          readOutcome: 'error:permission-denied',
          transactionOutcome: 'error:permission-denied',
          finalCount: 0,
        },
      });

      const failingAuthSubject: typeof fixture.subject = {
        ...fixture.subject,
        async signInPrimaryAs(role) {
          if (role === 'bob') throw new Error('simulated auth canary timeout');
          await fixture.subject.signInPrimaryAs(role);
        },
      };
      await expect(
        observeFirestoreAuthSwitchTransactionAndBatch(failingAuthSubject, {
          transactionTimeoutMs: 2_000,
        }),
      ).rejects.toThrow('simulated auth canary timeout');

      const transientTxSubject: typeof fixture.subject = {
        ...fixture.subject,
        async runPrimaryTransaction(updateFn) {
          await updateFn({
            async get() {
              throw codedError('unavailable');
            },
            update() {
              return undefined;
            },
          });
        },
      };
      await expect(
        observeFirestoreAuthSwitchTransactionAndBatch(transientTxSubject, {
          transactionTimeoutMs: 2_000,
        }),
      ).rejects.toThrow('unavailable');
    } finally {
      fixture.dispose();
    }
  });
});
