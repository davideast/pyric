import type { Probe } from '../../rigs/types.ts';
import {
  captureFirestoreOutcome,
  firestoreErrorCodeOf,
  isNonRecordableFirestoreError,
  scrubScopedFirestoreRunPath,
  withFirestoreProbeTimeout,
} from '../../src/firestore-scoped-rules-probe-guards.ts';

const DEFAULT_TX_TIMEOUT_MS = 45_000;

interface BatchRefusalOutcome {
  readonly threw: boolean;
  readonly threwSynchronously: boolean;
  readonly code: string | null;
  readonly errorName: string | null;
  readonly isFirebaseError: boolean;
  readonly message: string | null;
}

interface ProbeWriteBatch<DocRefHandle> {
  set(ref: DocRefHandle, data: Record<string, unknown>): unknown;
  update(ref: DocRefHandle, data: Record<string, unknown>): unknown;
  delete(ref: DocRefHandle): unknown;
  commit(): Promise<void>;
}

interface ProbeTransaction<DocRefHandle> {
  get(ref: DocRefHandle): Promise<Record<string, unknown> | undefined>;
  update(ref: DocRefHandle, data: Record<string, unknown>): unknown;
}

export interface WriteBatchCrossInstanceSubject<DocRefHandle> {
  createPrimaryBatch(): ProbeWriteBatch<DocRefHandle>;
  otherAppSameProjectRef(relPath: string): DocRefHandle;
  sameAppNamedDatabaseRef(relPath: string): DocRefHandle;
  otherAppDifferentProjectRef(relPath: string): DocRefHandle;
  isFirebaseError(err: unknown): boolean;
}

export interface AuthSwitchTransactionAndBatchSubject<DocRefHandle>
  extends WriteBatchCrossInstanceSubject<DocRefHandle> {
  readonly aliceUid: string;
  readonly bobUid: string;
  seedAdminDoc(relPath: string, data: Record<string, unknown>): Promise<void>;
  readPrimaryAdminDoc(relPath: string): Promise<Record<string, unknown> | undefined>;
  readSecondaryAdminDoc(relPath: string): Promise<Record<string, unknown> | undefined>;
  signInPrimaryAs(role: 'alice' | 'bob'): Promise<void>;
  signOutPrimary(): Promise<void>;
  signInSecondaryAs(role: 'alice' | 'bob'): Promise<void>;
  primaryDocRef(relPath: string): DocRefHandle;
  createSecondaryBatch(): ProbeWriteBatch<DocRefHandle>;
  runPrimaryTransaction(
    updateFn: (tx: ProbeTransaction<DocRefHandle>) => Promise<void>,
  ): Promise<void>;
}

export function buildAuthSwitchTransactionAndBatchRulesBlock(runId: string): string {
  return [
    `      // @pyric/oracle-auth-tx-batch-${runId}`,
    `      match /__pyric_fs_probe/${runId} {`,
    '        match /__ready/{id} {',
    '          allow read, write: if request.auth != null;',
    '        }',
    '        match /anon_only/{id} {',
    '          allow read: if request.auth == null;',
    '        }',
    '        match /users/{uid}/meta/{id} {',
    '          allow read: if request.auth != null && request.auth.uid == uid;',
    '        }',
    '        match /users/{uid}/docs/{id} {',
    '          allow read, write: if request.auth != null && request.auth.uid == uid;',
    '        }',
    '      }',
  ].join('\n');
}

function captureSyncBatchCall(
  fn: () => unknown,
  isFirebaseError: (err: unknown) => boolean,
): BatchRefusalOutcome {
  try {
    fn();
    return {
      threw: false,
      threwSynchronously: false,
      code: null,
      errorName: null,
      isFirebaseError: false,
      message: null,
    };
  } catch (err) {
    let code: string | null = null;
    let errorName: string | null = null;
    let message = String(err);
    if (err !== null && typeof err === 'object') {
      const shaped = err as { code?: unknown; name?: unknown; message?: unknown };
      if (typeof shaped.code === 'string') code = shaped.code;
      if (typeof shaped.name === 'string') errorName = shaped.name;
      if (typeof shaped.message === 'string') message = shaped.message;
    }
    return {
      threw: true,
      threwSynchronously: true,
      code,
      errorName,
      isFirebaseError: isFirebaseError(err),
      message: scrubScopedFirestoreRunPath(message),
    };
  }
}

function observeForeignRefOps<DocRefHandle>(
  batch: ProbeWriteBatch<DocRefHandle>,
  foreignRef: DocRefHandle,
  isFirebaseError: (err: unknown) => boolean,
): Record<string, BatchRefusalOutcome> {
  return {
    set: captureSyncBatchCall(() => batch.set(foreignRef, { tag: 'foreign' }), isFirebaseError),
    update: captureSyncBatchCall(() => batch.update(foreignRef, { tag: 'foreign' }), isFirebaseError),
    delete: captureSyncBatchCall(() => batch.delete(foreignRef), isFirebaseError),
  };
}

export function observeWriteBatchCrossInstanceRefusals<DocRefHandle>(
  subject: WriteBatchCrossInstanceSubject<DocRefHandle>,
): Record<string, unknown> {
  const batch = subject.createPrimaryBatch();
  return {
    otherAppSameProject: observeForeignRefOps(
      batch,
      subject.otherAppSameProjectRef('items/foreign-same-project'),
      subject.isFirebaseError,
    ),
    sameAppNamedDatabase: observeForeignRefOps(
      batch,
      subject.sameAppNamedDatabaseRef('items/foreign-named-db'),
      subject.isFirebaseError,
    ),
    otherAppDifferentProject: observeForeignRefOps(
      batch,
      subject.otherAppDifferentProjectRef('items/foreign-other-project'),
      subject.isFirebaseError,
    ),
  };
}

function readCount(doc: Record<string, unknown> | undefined): number | null {
  if (doc === undefined) return null;
  if (typeof doc.count === 'number') return doc.count;
  return null;
}

function readTag(doc: Record<string, unknown> | undefined): string | null {
  if (doc === undefined) return null;
  if (typeof doc.tag === 'string') return doc.tag;
  return null;
}

async function runTransactionAuthArm<DocRefHandle>(
  subject: AuthSwitchTransactionAndBatchSubject<DocRefHandle>,
  options: {
    label: string;
    relPath: string;
    switchPhase: 'none' | 'before-read' | 'after-read';
    switchAuth?: () => Promise<void>;
    timeoutMs: number;
  },
): Promise<Record<string, unknown>> {
  await subject.seedAdminDoc(options.relPath, { count: 0 });
  await subject.signInPrimaryAs('alice');
  const ref = subject.primaryDocRef(options.relPath);

  let attempts = 0;
  let readOutcome = 'not-reached';
  let authSwitchFailed = false;
  let authSwitchError: unknown;

  const performSwitch = async (): Promise<void> => {
    if (options.switchAuth === undefined) return;
    try {
      await options.switchAuth();
    } catch (err) {
      authSwitchFailed = true;
      authSwitchError = err;
      throw err;
    }
  };

  let transactionOutcome = 'allowed';
  try {
    await withFirestoreProbeTimeout(
      subject.runPrimaryTransaction(async (tx) => {
        attempts += 1;
        if (options.switchPhase === 'before-read') {
          await performSwitch();
        }
        let data: Record<string, unknown> | undefined;
        try {
          data = await tx.get(ref);
          readOutcome = 'allowed';
        } catch (err) {
          if (isNonRecordableFirestoreError(err)) {
            throw err;
          }
          readOutcome = `error:${firestoreErrorCodeOf(err)}`;
          throw err;
        }
        if (options.switchPhase === 'after-read') {
          await performSwitch();
        }
        const currentCount = readCount(data) ?? 0;
        tx.update(ref, { count: currentCount + 1 });
      }),
      options.timeoutMs,
      options.label,
    );
  } catch (err) {
    if (authSwitchFailed) {
      throw authSwitchError;
    }
    if (isNonRecordableFirestoreError(err)) {
      throw err;
    }
    transactionOutcome = `error:${firestoreErrorCodeOf(err)}`;
  }

  const finalCount = readCount(await subject.readPrimaryAdminDoc(options.relPath));
  return { attempts, readOutcome, transactionOutcome, finalCount };
}

async function observeBatchAuthArm<DocRefHandle>(
  subject: AuthSwitchTransactionAndBatchSubject<DocRefHandle>,
  options: {
    label: string;
    relPath: string;
    tag: string;
    queueAfterSwitch: boolean;
    switchAuth: () => Promise<void>;
  },
): Promise<Record<string, unknown>> {
  await subject.signInPrimaryAs('alice');
  const batch = subject.createPrimaryBatch();
  const ref = subject.primaryDocRef(options.relPath);
  if (!options.queueAfterSwitch) {
    batch.set(ref, { tag: options.tag });
  }
  await options.switchAuth();
  if (options.queueAfterSwitch) {
    batch.set(ref, { tag: options.tag });
  }
  const commitOutcome = await captureFirestoreOutcome(() => batch.commit(), {
    label: options.label,
  });
  const storedTag = readTag(await subject.readPrimaryAdminDoc(options.relPath));
  return { commitOutcome, storedTag };
}

export async function observeFirestoreAuthSwitchTransactionAndBatch<DocRefHandle>(
  subject: AuthSwitchTransactionAndBatchSubject<DocRefHandle>,
  options: { transactionTimeoutMs?: number } = {},
): Promise<Record<string, unknown>> {
  const timeoutMs = options.transactionTimeoutMs ?? DEFAULT_TX_TIMEOUT_MS;
  const aliceDocs = `users/${subject.aliceUid}/docs`;
  const bobDocs = `users/${subject.bobUid}/docs`;

  const transactionAcrossAuthSwitch = {
    sameUserControl: await runTransactionAuthArm(subject, {
      label: 'tx sameUserControl',
      relPath: `${aliceDocs}/tx_control_alice`,
      switchPhase: 'none',
      timeoutMs,
    }),
    switchBeforeReadAlice: await runTransactionAuthArm(subject, {
      label: 'tx switchBeforeReadAlice',
      relPath: `${aliceDocs}/tx_read_alice`,
      switchPhase: 'before-read',
      switchAuth: () => subject.signInPrimaryAs('bob'),
      timeoutMs,
    }),
    switchBeforeReadBob: await runTransactionAuthArm(subject, {
      label: 'tx switchBeforeReadBob',
      relPath: `${bobDocs}/tx_read_bob`,
      switchPhase: 'before-read',
      switchAuth: () => subject.signInPrimaryAs('bob'),
      timeoutMs,
    }),
    switchAfterReadBeforeCommitAlice: await runTransactionAuthArm(subject, {
      label: 'tx switchAfterReadBeforeCommitAlice',
      relPath: `${aliceDocs}/tx_commit_alice`,
      switchPhase: 'after-read',
      switchAuth: () => subject.signInPrimaryAs('bob'),
      timeoutMs,
    }),
    signOutBeforeReadAlice: await runTransactionAuthArm(subject, {
      label: 'tx signOutBeforeReadAlice',
      relPath: `${aliceDocs}/tx_signout_alice`,
      switchPhase: 'before-read',
      switchAuth: () => subject.signOutPrimary(),
      timeoutMs,
    }),
  };

  await subject.signInPrimaryAs('alice');
  await subject.signInSecondaryAs('bob');
  const refusals = observeWriteBatchCrossInstanceRefusals(subject);

  const foreignRefusedPath = `${aliceDocs}/batch_foreign_refused`;
  const ownAfterRefusalPath = `${aliceDocs}/batch_own_after_refusal`;
  const recoveryBatch = subject.createPrimaryBatch();
  const foreignSetRefusal = captureSyncBatchCall(
    () => recoveryBatch.set(subject.otherAppSameProjectRef(foreignRefusedPath), { tag: 'foreign' }),
    subject.isFirebaseError,
  );
  recoveryBatch.set(subject.primaryDocRef(ownAfterRefusalPath), { tag: 'from-primary' });
  const recoveryCommitOutcome = await captureFirestoreOutcome(() => recoveryBatch.commit(), {
    label: 'batch recovery commit',
  });
  const foreignOnPrimary = await subject.readPrimaryAdminDoc(foreignRefusedPath);
  const foreignOnSecondary = await subject.readSecondaryAdminDoc(foreignRefusedPath);

  const primaryToBobPath = `${bobDocs}/batch_primary_to_bob`;
  const primaryToBobBatch = subject.createPrimaryBatch();
  primaryToBobBatch.set(subject.primaryDocRef(primaryToBobPath), { tag: 'from-primary' });
  const primaryToBobOutcome = await captureFirestoreOutcome(() => primaryToBobBatch.commit(), {
    label: 'batch primary to bob',
  });

  const secondaryToBobPath = `${bobDocs}/batch_secondary_to_bob`;
  const secondaryToBobBatch = subject.createSecondaryBatch();
  secondaryToBobBatch.set(subject.otherAppSameProjectRef(secondaryToBobPath), {
    tag: 'from-secondary',
  });
  const secondaryToBobOutcome = await captureFirestoreOutcome(() => secondaryToBobBatch.commit(), {
    label: 'batch secondary to bob',
  });

  const writeBatchCrossInstance = {
    refusals,
    recoveryAndCrossAppIsolation: {
      foreignSetRefusal,
      recoveryCommitOutcome,
      ownDocTag: readTag(await subject.readPrimaryAdminDoc(ownAfterRefusalPath)),
      foreignDocExists: foreignOnPrimary !== undefined || foreignOnSecondary !== undefined,
      primaryBatchToBobWhileSecondaryIsBob: {
        commitOutcome: primaryToBobOutcome,
        storedTag: readTag(await subject.readPrimaryAdminDoc(primaryToBobPath)),
      },
      secondaryBatchToBob: {
        commitOutcome: secondaryToBobOutcome,
        storedTag: readTag(await subject.readSecondaryAdminDoc(secondaryToBobPath)),
      },
    },
  };

  const writeBatchAcrossAuthSwitch = {
    queuedAsAliceForAliceCommittedAsBob: await observeBatchAuthArm(subject, {
      label: 'batch queued alice for alice committed bob',
      relPath: `${aliceDocs}/batch_alice_as_bob`,
      tag: 'alice-queued',
      queueAfterSwitch: false,
      switchAuth: () => subject.signInPrimaryAs('bob'),
    }),
    queuedAsAliceForBobCommittedAsBob: await observeBatchAuthArm(subject, {
      label: 'batch queued alice for bob committed bob',
      relPath: `${bobDocs}/batch_bob_as_bob`,
      tag: 'alice-queued-for-bob',
      queueAfterSwitch: false,
      switchAuth: () => subject.signInPrimaryAs('bob'),
    }),
    queuedAsAliceForAliceCommittedSignedOut: await observeBatchAuthArm(subject, {
      label: 'batch queued alice for alice committed signed-out',
      relPath: `${aliceDocs}/batch_alice_signed_out`,
      tag: 'alice-queued',
      queueAfterSwitch: false,
      switchAuth: () => subject.signOutPrimary(),
    }),
    constructedAsAliceQueuedAndCommittedAsBob: await observeBatchAuthArm(subject, {
      label: 'batch constructed alice queued and committed bob',
      relPath: `${bobDocs}/batch_empty_then_bob`,
      tag: 'bob-queued',
      queueAfterSwitch: true,
      switchAuth: () => subject.signInPrimaryAs('bob'),
    }),
  };

  return {
    transactionAcrossAuthSwitch,
    writeBatchCrossInstance,
    writeBatchAcrossAuthSwitch,
  };
}

export const probe: Probe = {
  rig: 'sdk-probes',
  requires: ['web-config', 'firestore-rules', 'admin-auth', 'admin-firestore'],
  oracleTier: 'live-firebase-backend',
  pendingRowLink: true,
  matrixRow: '',
  rowIds: [],
  description:
    'firebase/firestore runTransaction identity across mid-callback Auth switches (before tx.get, after tx.get before commit, and sign-out), writeBatch cross-instance DocumentReference refusals and cross-app isolation, and writeBatch commit identity when Auth switches after batch construction.',
  async observe(): Promise<Record<string, unknown>> {
    const { withScopedFirestoreRulesSession } = await import(
      '../../src/firestore-scoped-rules-probe-session.ts'
    );

    return withScopedFirestoreRulesSession(
      {
        prefix: 'atb',
        label: 'auth-tx-batch',
        markerFor: (runId) => `@pyric/oracle-auth-tx-batch-${runId}`,
        buildRulesBlock: buildAuthSwitchTransactionAndBatchRulesBlock,
      },
      async (ctx) => {
        const aliceUid = ctx.uidFor('alice');
        const bobUid = ctx.uidFor('bob');
        await ctx.adminDb.doc(`${ctx.basePath}/users/${aliceUid}/meta/auth_ready`).set({ ok: true });
        await ctx.adminDb.doc(`${ctx.basePath}/users/${bobUid}/meta/auth_ready`).set({ ok: true });
        await ctx.adminDb.doc(`${ctx.basePath}/anon_only/auth_ready`).set({ ok: true });

        const primary = ctx.openClient('primary');
        const secondary = ctx.openClient('secondary');
        const primaryNamedDb = ctx.openFirestore(primary.app, 'other-db');
        const foreignProjectDb = ctx.openFirestoreApp('foreign-project', {
          projectId: 'demo-foreign-project',
        });

        await ctx.signInClient(primary, 'alice');
        await ctx.signInClient(secondary, 'bob');
        await ctx.waitForReady([
          { label: 'primary', db: primary.db },
          { label: 'secondary', db: secondary.db },
        ]);

        const fsSdk = ctx.firestoreSdk;
        const readAdmin = async (relPath: string) => {
          const snap = await ctx.adminDb.doc(`${ctx.basePath}/${relPath}`).get();
          return snap.data();
        };

        const subject: AuthSwitchTransactionAndBatchSubject<ReturnType<typeof fsSdk.doc>> = {
          aliceUid,
          bobUid,
          async seedAdminDoc(relPath, data) {
            await ctx.adminDb.doc(`${ctx.basePath}/${relPath}`).set(data);
          },
          readPrimaryAdminDoc: readAdmin,
          readSecondaryAdminDoc: readAdmin,
          async signInPrimaryAs(role) {
            const uid = ctx.uidFor(role);
            await ctx.signInClient(primary, role, `users/${uid}/meta/auth_ready`);
          },
          async signOutPrimary() {
            await ctx.signOutClient(primary, 'anon_only/auth_ready');
          },
          async signInSecondaryAs(role) {
            const uid = ctx.uidFor(role);
            await ctx.signInClient(secondary, role, `users/${uid}/meta/auth_ready`);
          },
          primaryDocRef: (relPath) => fsSdk.doc(primary.db, `${ctx.basePath}/${relPath}`),
          otherAppSameProjectRef: (relPath) => fsSdk.doc(secondary.db, `${ctx.basePath}/${relPath}`),
          sameAppNamedDatabaseRef: (relPath) =>
            fsSdk.doc(primaryNamedDb, `${ctx.basePath}/${relPath}`),
          otherAppDifferentProjectRef: (relPath) =>
            fsSdk.doc(foreignProjectDb, `${ctx.basePath}/${relPath}`),
          createPrimaryBatch: () => fsSdk.writeBatch(primary.db),
          createSecondaryBatch: () => fsSdk.writeBatch(secondary.db),
          isFirebaseError: (err) => err instanceof ctx.FirebaseError,
          async runPrimaryTransaction(updateFn) {
            await fsSdk.runTransaction(
              primary.db,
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

        return observeFirestoreAuthSwitchTransactionAndBatch(subject);
      },
    );
  },
};
