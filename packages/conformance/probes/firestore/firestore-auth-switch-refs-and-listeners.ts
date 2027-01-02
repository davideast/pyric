import type { Probe } from '../../rigs/types.ts';
import { FirestoreQueryTimeoutError } from '../../src/firestore-probe-outcomes.ts';
import { isNonRecordableFirestoreError } from '../../src/firestore-scoped-rules-probe-guards.ts';

type ListOutcome = { ok: true; ids: string[] } | { ok: false; code: string };

export interface AuthSwitchRefsAndListenersSubject<DocRefHandle, CollRefHandle> {
  readonly aliceUid: string;
  readonly bobUid: string;
  seedAdminDoc(relPath: string, data: Record<string, unknown>): Promise<void>;
  readAdminDoc(relPath: string): Promise<Record<string, unknown> | undefined>;
  countAdminCollection(relPath: string): Promise<number>;
  signInAs(role: 'alice' | 'bob'): Promise<void>;
  signOut(): Promise<void>;
  docRef(relPath: string): DocRefHandle;
  collectionRef(relPath: string): CollRefHandle;
  docFromCollection(coll: CollRefHandle, id: string): DocRefHandle;
  getDocOutcome(ref: DocRefHandle, label: string): Promise<string>;
  setDocOutcome(ref: DocRefHandle, data: Record<string, unknown>, label: string): Promise<string>;
  updateDocOutcome(ref: DocRefHandle, data: Record<string, unknown>, label: string): Promise<string>;
  getDocsOutcome(coll: CollRefHandle, label: string): Promise<ListOutcome>;
  addDocOutcome(coll: CollRefHandle, data: Record<string, unknown>, label: string): Promise<string>;
  subscribeDoc(
    relPath: string,
    onNext: (data: Record<string, unknown> | undefined) => void,
    onError: (code: string) => void,
  ): () => void;
  subscribeCollection(
    relPath: string,
    onNext: (sortedIds: string[]) => void,
    onError: (code: string) => void,
  ): () => void;
}

export function buildAuthSwitchRefsAndListenersRulesBlock(runId: string): string {
  return [
    `      // @pyric/oracle-auth-refs-listeners-${runId}`,
    `      match /__pyric_fs_probe/${runId} {`,
    '        match /__ready/{id} {',
    '          allow read, write: if request.auth != null;',
    '        }',
    '        match /anon_only/{id} {',
    '          allow read, write: if request.auth == null;',
    '        }',
    '        match /public/{id} {',
    '          allow read: if true;',
    '          allow write: if false;',
    '        }',
    '        match /shared/{id} {',
    '          allow read: if request.auth != null;',
    '          allow write: if false;',
    '        }',
    '        match /users/{uid}/meta/{id} {',
    '          allow read: if request.auth != null && request.auth.uid == uid;',
    '        }',
    '        match /users/{uid}/docs/{id} {',
    '          allow read, write: if request.auth != null && request.auth.uid == uid;',
    '        }',
    '        match /users/{uid}/items/{id} {',
    '          allow read, write: if request.auth != null && request.auth.uid == uid;',
    '        }',
    '        match /users/{uid}/watched_items/{id} {',
    '          allow read, write: if request.auth != null && request.auth.uid == uid;',
    '        }',
    '      }',
  ].join('\n');
}

function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
  pollMs = 20,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    function tick(): void {
      if (predicate()) {
        resolve(true);
        return;
      }
      if (Date.now() >= deadline) {
        resolve(false);
        return;
      }
      setTimeout(tick, pollMs);
    }
    tick();
  });
}

async function requireCondition(
  predicate: () => boolean,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const satisfied = await waitForCondition(predicate, timeoutMs);
  if (!satisfied) {
    throw new FirestoreQueryTimeoutError(timeoutMs, label);
  }
}

function readNumericField(doc: Record<string, unknown> | undefined, field: string): number | null {
  if (doc === undefined) return null;
  const raw = doc[field];
  if (typeof raw === 'number') return raw;
  return null;
}

async function observeHeldRefs<DocRefHandle, CollRefHandle>(
  subject: AuthSwitchRefsAndListenersSubject<DocRefHandle, CollRefHandle>,
): Promise<Record<string, unknown>> {
  const aliceDocPath = `users/${subject.aliceUid}/docs/held`;
  const bobDocPath = `users/${subject.bobUid}/docs/held`;
  const aliceCollPath = `users/${subject.aliceUid}/items`;
  const bobCollPath = `users/${subject.bobUid}/items`;
  const anonDocPath = 'anon_only/held';

  await subject.seedAdminDoc(aliceDocPath, { owner: 'alice', step: 0 });
  await subject.seedAdminDoc(bobDocPath, { owner: 'bob', step: 0 });
  await subject.seedAdminDoc(`${aliceCollPath}/a1`, { label: 'a1' });
  await subject.seedAdminDoc(`${bobCollPath}/b1`, { label: 'b1' });
  await subject.seedAdminDoc(anonDocPath, { label: 'anon', step: 0 });

  await subject.signInAs('alice');

  // Construct every reference once while signed in as alice, then reuse across auth changes.
  const heldAliceDoc = subject.docRef(aliceDocPath);
  const heldBobDoc = subject.docRef(bobDocPath);
  const heldAnonDoc = subject.docRef(anonDocPath);
  const heldAliceColl = subject.collectionRef(aliceCollPath);
  const heldBobColl = subject.collectionRef(bobCollPath);
  const heldBobChildDoc = subject.docFromCollection(heldBobColl, 'b2');

  const asAlice = {
    readOwnDoc: await subject.getDocOutcome(heldAliceDoc, 'alice read own doc'),
    readBobDoc: await subject.getDocOutcome(heldBobDoc, 'alice read bob doc'),
    writeBobDoc: await subject.setDocOutcome(heldBobDoc, { owner: 'bob', step: 99 }, 'alice write bob doc'),
    listOwnColl: await subject.getDocsOutcome(heldAliceColl, 'alice list own coll'),
    listBobColl: await subject.getDocsOutcome(heldBobColl, 'alice list bob coll'),
    writeAnonDoc: await subject.setDocOutcome(heldAnonDoc, { label: 'anon', step: 99 }, 'alice write anon doc'),
  };

  await subject.signInAs('bob');
  const asBob = {
    readHeldAliceDoc: await subject.getDocOutcome(heldAliceDoc, 'bob read held alice doc'),
    writeHeldAliceDoc: await subject.setDocOutcome(
      heldAliceDoc,
      { owner: 'alice', step: 99 },
      'bob write held alice doc',
    ),
    updateHeldAliceDoc: await subject.updateDocOutcome(
      heldAliceDoc,
      { step: 98 },
      'bob update held alice doc',
    ),
    readHeldBobDoc: await subject.getDocOutcome(heldBobDoc, 'bob read held bob doc'),
    writeHeldBobDoc: await subject.setDocOutcome(
      heldBobDoc,
      { owner: 'bob', step: 1 },
      'bob write held bob doc',
    ),
    listHeldAliceColl: await subject.getDocsOutcome(heldAliceColl, 'bob list held alice coll'),
    listHeldBobColl: await subject.getDocsOutcome(heldBobColl, 'bob list held bob coll'),
    writeHeldBobChildDoc: await subject.setDocOutcome(
      heldBobChildDoc,
      { label: 'b2' },
      'bob write held bob child doc',
    ),
    addToHeldBobColl: await subject.addDocOutcome(heldBobColl, { label: 'b-auto' }, 'bob add to held bob coll'),
    addToHeldAliceColl: await subject.addDocOutcome(
      heldAliceColl,
      { label: 'denied' },
      'bob add to held alice coll',
    ),
  };

  await subject.signOut();
  const asSignedOut = {
    readHeldBobDoc: await subject.getDocOutcome(heldBobDoc, 'signed-out read held bob doc'),
    listHeldBobColl: await subject.getDocsOutcome(heldBobColl, 'signed-out list held bob coll'),
    writeHeldAnonDoc: await subject.setDocOutcome(
      heldAnonDoc,
      { label: 'anon', step: 1 },
      'signed-out write held anon doc',
    ),
    readHeldAnonDoc: await subject.getDocOutcome(heldAnonDoc, 'signed-out read held anon doc'),
  };

  const storedAfter = {
    aliceDocStep: readNumericField(await subject.readAdminDoc(aliceDocPath), 'step'),
    bobDocStep: readNumericField(await subject.readAdminDoc(bobDocPath), 'step'),
    anonDocStep: readNumericField(await subject.readAdminDoc(anonDocPath), 'step'),
    aliceCollCount: await subject.countAdminCollection(aliceCollPath),
    bobCollCount: await subject.countAdminCollection(bobCollPath),
  };

  return { asAlice, asBob, asSignedOut, storedAfter };
}

async function observeListeners<DocRefHandle, CollRefHandle>(
  subject: AuthSwitchRefsAndListenersSubject<DocRefHandle, CollRefHandle>,
  waitTimeoutMs: number,
  quietWaitMs: number,
): Promise<Record<string, unknown>> {
  const aliceDocPath = `users/${subject.aliceUid}/docs/watched`;
  const aliceCollPath = `users/${subject.aliceUid}/watched_items`;
  const sharedDocPath = 'shared/watched';
  const heartbeatPath = 'public/heartbeat';

  await subject.seedAdminDoc(aliceDocPath, { count: 0 });
  await subject.seedAdminDoc(`${aliceCollPath}/w1`, { label: 'w1' });
  await subject.seedAdminDoc(sharedDocPath, { step: 0 });
  await subject.seedAdminDoc(heartbeatPath, { tick: 0 });

  await subject.signInAs('alice');

  const unsubs: Array<() => void> = [];
  const aliceDocCounts: number[] = [];
  let aliceDocError: string | null = null;
  const aliceCollSnapshots: string[][] = [];
  let aliceCollError: string | null = null;
  const sharedSteps: number[] = [];
  let sharedError: string | null = null;
  const heartbeatTicks: number[] = [];
  let heartbeatError: string | null = null;

  const requireHeartbeat = async (tick: number, label: string): Promise<void> => {
    await requireCondition(
      () => heartbeatTicks.includes(tick) || heartbeatError !== null,
      waitTimeoutMs,
      label,
    );
    if (heartbeatError !== null) {
      throw new Error(`Public heartbeat listener failed during ${label}: ${heartbeatError}`);
    }
  };

  try {
    unsubs.push(
      subject.subscribeDoc(
        aliceDocPath,
        (data) => {
          const count = readNumericField(data, 'count');
          if (count !== null) aliceDocCounts.push(count);
        },
        (code) => {
          aliceDocError = code;
        },
      ),
    );
    unsubs.push(
      subject.subscribeCollection(
        aliceCollPath,
        (sortedIds) => {
          aliceCollSnapshots.push([...sortedIds]);
        },
        (code) => {
          aliceCollError = code;
        },
      ),
    );
    unsubs.push(
      subject.subscribeDoc(
        sharedDocPath,
        (data) => {
          const step = readNumericField(data, 'step');
          if (step !== null) sharedSteps.push(step);
        },
        (code) => {
          sharedError = code;
        },
      ),
    );
    unsubs.push(
      subject.subscribeDoc(
        heartbeatPath,
        (data) => {
          const tick = readNumericField(data, 'tick');
          if (tick !== null) heartbeatTicks.push(tick);
        },
        (code) => {
          heartbeatError = code;
        },
      ),
    );

    await requireHeartbeat(0, 'initial heartbeat');
    await requireCondition(
      () =>
        (aliceDocCounts.length >= 1 || aliceDocError !== null) &&
        (aliceCollSnapshots.length >= 1 || aliceCollError !== null) &&
        (sharedSteps.length >= 1 || sharedError !== null),
      waitTimeoutMs,
      'initial listener snapshots',
    );

    await subject.signInAs('bob');
    await waitForCondition(
      () => aliceDocError !== null && aliceCollError !== null,
      waitTimeoutMs,
    );
    await subject.seedAdminDoc(aliceDocPath, { count: 1 });
    await subject.seedAdminDoc(`${aliceCollPath}/w2`, { label: 'w2' });
    await subject.seedAdminDoc(sharedDocPath, { step: 1 });
    await subject.seedAdminDoc(heartbeatPath, { tick: 1 });
    await requireHeartbeat(1, 'post-bob heartbeat');
    await requireCondition(
      () => sharedSteps.includes(1) || sharedError !== null,
      waitTimeoutMs,
      'post-bob shared listener update',
    );
    await waitForCondition(
      () =>
        aliceDocCounts.includes(1) &&
        aliceCollSnapshots.some((ids) => ids.includes('w2')),
      quietWaitMs,
    );

    const aliceDocErrorAfterBob = aliceDocError;
    const aliceDocCountsAfterBob = [...aliceDocCounts];
    const aliceCollErrorAfterBob = aliceCollError;
    const aliceCollSnapshotsAfterBob = aliceCollSnapshots.map((ids) => [...ids]);
    const sharedErrorAfterBob = sharedError;
    const sharedStepsAfterBob = [...sharedSteps];

    await subject.signOut();
    await waitForCondition(() => sharedError !== null, waitTimeoutMs);
    await subject.seedAdminDoc(sharedDocPath, { step: 2 });
    await subject.seedAdminDoc(heartbeatPath, { tick: 2 });
    await requireHeartbeat(2, 'post-signout heartbeat');
    await waitForCondition(() => sharedSteps.includes(2), quietWaitMs);

    const sharedErrorAfterSignOut = sharedError;
    const sharedStepsAfterSignOut = [...sharedSteps];

    await subject.signInAs('alice');
    await subject.seedAdminDoc(aliceDocPath, { count: 2 });
    await subject.seedAdminDoc(`${aliceCollPath}/w3`, { label: 'w3' });
    await subject.seedAdminDoc(heartbeatPath, { tick: 3 });
    await requireHeartbeat(3, 'post-return-alice heartbeat');
    await waitForCondition(
      () =>
        aliceDocCounts.includes(2) &&
        aliceCollSnapshots.some((ids) => ids.includes('w3')),
      quietWaitMs,
    );

    const assertRecordableListenerError = (label: string, code: string | null): void => {
      if (code !== null && isNonRecordableFirestoreError({ code })) {
        throw new Error(`Listener '${label}' reported non-recordable error '${code}'`);
      }
    };
    assertRecordableListenerError('ownerDocListener', aliceDocErrorAfterBob);
    assertRecordableListenerError('ownerCollectionListener', aliceCollErrorAfterBob);
    assertRecordableListenerError('sharedAuthDocListener (bob)', sharedErrorAfterBob);
    assertRecordableListenerError('sharedAuthDocListener (signed-out)', sharedErrorAfterSignOut);

    return {
      ownerDocListener: {
        errorCodeAfterBobSwitch: aliceDocErrorAfterBob,
        countsAfterBobWrite: aliceDocCountsAfterBob,
        revivedAfterReturnToAlice: aliceDocCounts.includes(2),
        finalCounts: [...aliceDocCounts],
      },
      ownerCollectionListener: {
        errorCodeAfterBobSwitch: aliceCollErrorAfterBob,
        snapshotsAfterBobWrite: aliceCollSnapshotsAfterBob,
        revivedAfterReturnToAlice: aliceCollSnapshots.some((ids) => ids.includes('w3')),
        finalSnapshots: aliceCollSnapshots.map((ids) => [...ids]),
      },
      sharedAuthDocListener: {
        errorCodeAfterBobSwitch: sharedErrorAfterBob,
        stepsAfterBobWrite: sharedStepsAfterBob,
        errorCodeAfterSignOut: sharedErrorAfterSignOut,
        stepsAfterSignOutWrite: sharedStepsAfterSignOut,
      },
    };
  } finally {
    for (const unsub of unsubs) {
      unsub();
    }
  }
}

export async function observeFirestoreAuthSwitchRefsAndListeners<DocRefHandle, CollRefHandle>(
  subject: AuthSwitchRefsAndListenersSubject<DocRefHandle, CollRefHandle>,
  timing: { waitTimeoutMs?: number; quietWaitMs?: number } = {},
): Promise<Record<string, unknown>> {
  const waitTimeoutMs = timing.waitTimeoutMs ?? 10_000;
  const quietWaitMs = timing.quietWaitMs ?? 400;
  const heldRefs = await observeHeldRefs(subject);
  const listeners = await observeListeners(subject, waitTimeoutMs, quietWaitMs);
  return { heldRefs, listeners };
}

export const probe: Probe = {
  rig: 'sdk-probes',
  requires: ['web-config', 'firestore-rules', 'admin-auth', 'admin-firestore'],
  oracleTier: 'live-firebase-backend',
  pendingRowLink: true,
  matrixRow: '',
  rowIds: [],
  description:
    'firebase/firestore held DocumentReference and CollectionReference rule evaluation across Auth user switches (alice -> bob -> signed out), and owner-gated doc, owner-gated collection, and shared auth-gated onSnapshot listeners across alice -> bob -> signed out -> alice.',
  async observe(): Promise<Record<string, unknown>> {
    const [
      {
        captureFirestoreOutcome,
        firestoreErrorCodeOf,
        withFirestoreProbeTimeout,
      },
      { withScopedFirestoreRulesSession },
    ] = await Promise.all([
      import('../../src/firestore-scoped-rules-probe-guards.ts'),
      import('../../src/firestore-scoped-rules-probe-session.ts'),
    ]);

    return withScopedFirestoreRulesSession(
      {
        prefix: 'arl',
        label: 'auth-refs-listeners',
        markerFor: (runId) => `@pyric/oracle-auth-refs-listeners-${runId}`,
        buildRulesBlock: buildAuthSwitchRefsAndListenersRulesBlock,
      },
      async (ctx) => {
        const aliceUid = ctx.uidFor('alice');
        const bobUid = ctx.uidFor('bob');
        await ctx.adminDb.doc(`${ctx.basePath}/users/${aliceUid}/meta/auth_ready`).set({ ok: true });
        await ctx.adminDb.doc(`${ctx.basePath}/users/${bobUid}/meta/auth_ready`).set({ ok: true });
        await ctx.adminDb.doc(`${ctx.basePath}/anon_only/auth_ready`).set({ ok: true });

        const client = ctx.openClient('client');
        await ctx.signInClient(client, 'alice');
        await ctx.waitForReady([{ label: 'client', db: client.db }]);

        const fsSdk = ctx.firestoreSdk;
        const subject: AuthSwitchRefsAndListenersSubject<
          ReturnType<typeof fsSdk.doc>,
          ReturnType<typeof fsSdk.collection>
        > = {
          aliceUid,
          bobUid,
          async seedAdminDoc(relPath, data) {
            await ctx.adminDb.doc(`${ctx.basePath}/${relPath}`).set(data);
          },
          async readAdminDoc(relPath) {
            const snap = await ctx.adminDb.doc(`${ctx.basePath}/${relPath}`).get();
            return snap.data();
          },
          async countAdminCollection(relPath) {
            const snap = await ctx.adminDb.collection(`${ctx.basePath}/${relPath}`).get();
            return snap.size;
          },
          async signInAs(role) {
            const uid = ctx.uidFor(role);
            await ctx.signInClient(client, role, `users/${uid}/meta/auth_ready`);
          },
          async signOut() {
            await ctx.signOutClient(client, 'anon_only/auth_ready');
          },
          docRef: (relPath) => fsSdk.doc(client.db, `${ctx.basePath}/${relPath}`),
          collectionRef: (relPath) => fsSdk.collection(client.db, `${ctx.basePath}/${relPath}`),
          docFromCollection: (coll, id) => fsSdk.doc(coll, id),
          getDocOutcome: (ref, label) => captureFirestoreOutcome(() => fsSdk.getDoc(ref), { label }),
          setDocOutcome: (ref, data, label) =>
            captureFirestoreOutcome(() => fsSdk.setDoc(ref, data), { label }),
          updateDocOutcome: (ref, data, label) =>
            captureFirestoreOutcome(() => fsSdk.updateDoc(ref, data), { label }),
          async getDocsOutcome(coll, label) {
            try {
              const snap = await withFirestoreProbeTimeout(fsSdk.getDocs(coll), 20_000, label);
              return { ok: true, ids: snap.docs.map((item) => item.id).sort() };
            } catch (err) {
              if (isNonRecordableFirestoreError(err)) {
                throw err;
              }
              return { ok: false, code: firestoreErrorCodeOf(err) };
            }
          },
          addDocOutcome: (coll, data, label) =>
            captureFirestoreOutcome(() => fsSdk.addDoc(coll, data), { label }),
          subscribeDoc(relPath, onNext, onError) {
            return fsSdk.onSnapshot(
              fsSdk.doc(client.db, `${ctx.basePath}/${relPath}`),
              (snap) => onNext(snap.data() as Record<string, unknown> | undefined),
              (err) => onError(firestoreErrorCodeOf(err)),
            );
          },
          subscribeCollection(relPath, onNext, onError) {
            return fsSdk.onSnapshot(
              fsSdk.collection(client.db, `${ctx.basePath}/${relPath}`),
              (snap) => onNext(snap.docs.map((item) => item.id).sort()),
              (err) => onError(firestoreErrorCodeOf(err)),
            );
          },
        };

        return observeFirestoreAuthSwitchRefsAndListeners(subject);
      },
    );
  },
};
