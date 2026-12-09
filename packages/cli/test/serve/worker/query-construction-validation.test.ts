/**
 * Served SharedWorker and Node-hosted query construction validation tests
 * comparing against upstream `firebase/firestore` (#1363):
 * FL-8..FL-19, FL-29 (getDocs + onSnapshot), FP-10, FP-11, FP-12, and FP-17.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import * as upstreamApp from 'firebase/app';
import * as upstreamFs from 'firebase/firestore';
import { FirebaseError } from 'pyric/app';
import {
  CollectionReference,
  DocumentReference,
  FieldPath,
  Query,
  documentId,
} from 'pyric/firestore';
import { setRules } from 'pyric/sandbox/firestore';
import * as workerClient from '../../../src/serve/worker/client.js';
import { connectClientToHost, makeHostCtx } from './integration-support.js';
import { hostedFirestoreContext } from './oracle-captures/hosted-firestore-support.js';

const OPEN_RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} { allow read, write: if true; }
  }
}`;

interface SyncOutcome {
  readonly threw: boolean;
  readonly name: string | null;
  readonly code: string | null;
  readonly message: string | null;
}

function captureSync(fn: () => unknown): SyncOutcome {
  try {
    fn();
    return { threw: false, name: null, code: null, message: null };
  } catch (error: unknown) {
    const candidate = error as { name?: unknown; code?: unknown; message?: unknown } | null;
    return {
      threw: true,
      name: typeof candidate?.name === 'string' ? candidate.name : null,
      code: typeof candidate?.code === 'string' ? candidate.code : null,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

interface ValidationPlane {
  readonly fs: any;
  readonly db: any;
  readonly col: any;
  readonly grp: any;
}

const VALIDATION_CASES: ReadonlyArray<readonly [string, (s: ValidationPlane) => unknown]> = [
  // FL-8 / FP-11
  ['FL-8 where in [] succeeds at where()', (s) => s.fs.where('a', 'in', [])],
  ['FL-8 query in [] refuses', (s) => s.fs.query(s.col, s.fs.where('a', 'in', []))],
  ['FL-8 query not-in [] refuses', (s) => s.fs.query(s.col, s.fs.where('a', 'not-in', []))],
  [
    'FL-8 query array-contains-any [] refuses',
    (s) => s.fs.query(s.col, s.fs.where('a', 'array-contains-any', [])),
  ],
  ['FL-8 query in non-array refuses', (s) => s.fs.query(s.col, s.fs.where('a', 'in', 'bad'))],
  ['FL-8 query or(in []) refuses', (s) => s.fs.query(s.col, s.fs.or(s.fs.where('a', 'in', [])))],

  // FL-9 / FP-11
  ['FL-9 two !=', (s) => s.fs.query(s.col, s.fs.where('a', '!=', 1), s.fs.where('b', '!=', 2))],
  [
    'FL-9 two not-in',
    (s) => s.fs.query(s.col, s.fs.where('a', 'not-in', [1]), s.fs.where('b', 'not-in', [2])),
  ],
  [
    'FL-9 != then not-in',
    (s) => s.fs.query(s.col, s.fs.where('a', '!=', 1), s.fs.where('b', 'not-in', [2])),
  ],
  [
    'FL-9 not-in then !=',
    (s) => s.fs.query(s.col, s.fs.where('a', 'not-in', [1]), s.fs.where('b', '!=', 2)),
  ],
  [
    'FL-9 in then not-in',
    (s) => s.fs.query(s.col, s.fs.where('a', 'in', [1]), s.fs.where('b', 'not-in', [2])),
  ],
  [
    'FL-9 not-in then array-contains-any',
    (s) =>
      s.fs.query(s.col, s.fs.where('a', 'not-in', [1]), s.fs.where('b', 'array-contains-any', [2])),
  ],
  [
    'FL-9 chained not-in + not-in',
    (s) =>
      s.fs.query(
        s.fs.query(s.col, s.fs.where('a', 'not-in', [1])),
        s.fs.where('b', 'not-in', [2]),
      ),
  ],
  [
    'FL-9 and(not-in, !=)',
    (s) => s.fs.query(s.col, s.fs.and(s.fs.where('a', 'not-in', [1]), s.fs.where('b', '!=', 2))),
  ],
  [
    'FL-9 or(not-in, in)',
    (s) => s.fs.query(s.col, s.fs.or(s.fs.where('a', 'not-in', [1]), s.fs.where('b', 'in', [2]))),
  ],
  ['FL-9 < null', (s) => s.fs.query(s.col, s.fs.where('a', '<', null))],
  ['FL-9 < NaN', (s) => s.fs.query(s.col, s.fs.where('a', '<', Number.NaN))],
  ['FL-9 startAt too many args', (s) => s.fs.query(s.col, s.fs.orderBy('a'), s.fs.startAt(1, 2))],
  ['FL-9 startAt with no orderBy', (s) => s.fs.query(s.col, s.fs.startAt(1))],
  ['FL-9 startAt empty args', (s) => s.fs.query(s.col, s.fs.orderBy('a'), s.fs.startAt())],

  // FL-10 / FP-10
  ['FP-10 where("")', (s) => s.fs.where('', '==', 1)],
  ['FP-10 where("a..b")', (s) => s.fs.where('a..b', '==', 1)],
  ['FP-10 where(".a")', (s) => s.fs.where('.a', '==', 1)],
  ['FP-10 where("a.")', (s) => s.fs.where('a.', '==', 1)],
  ['FP-10 where("a~b")', (s) => s.fs.where('a~b', '==', 1)],
  ['FP-10 where("a*b")', (s) => s.fs.where('a*b', '==', 1)],
  ['FP-10 where("a/b")', (s) => s.fs.where('a/b', '==', 1)],
  ['FP-10 where("a[b")', (s) => s.fs.where('a[b', '==', 1)],
  ['FP-10 where("a]b")', (s) => s.fs.where('a]b', '==', 1)],
  ['FP-10 orderBy("a..b")', (s) => s.fs.orderBy('a..b')],
  ['FP-10 orderBy("a/b")', (s) => s.fs.orderBy('a/b')],

  // FL-11 / FP-11
  ['FL-11 documentId() number', (s) => s.fs.query(s.col, s.fs.where(s.fs.documentId(), '==', 123))],
  ['FL-11 documentId() empty', (s) => s.fs.query(s.col, s.fs.where(s.fs.documentId(), '==', ''))],
  [
    'FL-11 documentId() slash on col',
    (s) => s.fs.query(s.col, s.fs.where(s.fs.documentId(), '==', 'a/b')),
  ],
  [
    'FL-11 documentId() odd on group',
    (s) => s.fs.query(s.grp, s.fs.where(s.fs.documentId(), '==', 'a')),
  ],
  [
    'FL-11 documentId() even on group succeeds',
    (s) => s.fs.query(s.grp, s.fs.where(s.fs.documentId(), '==', 'items/a')),
  ],
  [
    'FL-11 documentId() in invalid element',
    (s) => s.fs.query(s.col, s.fs.where(s.fs.documentId(), 'in', [123])),
  ],
  [
    'FL-11 documentId() array-contains',
    (s) => s.fs.query(s.col, s.fs.where(s.fs.documentId(), 'array-contains', 'a')),
  ],
  [
    'FL-11 documentId() array-contains-any',
    (s) => s.fs.query(s.col, s.fs.where(s.fs.documentId(), 'array-contains-any', ['a'])),
  ],
  [
    'FL-11 orderBy documentId() startAt number',
    (s) => s.fs.query(s.col, s.fs.orderBy(s.fs.documentId()), s.fs.startAt(123)),
  ],
  [
    'FL-11 orderBy documentId() startAt slash on col',
    (s) => s.fs.query(s.col, s.fs.orderBy(s.fs.documentId()), s.fs.startAt('a/b')),
  ],
  [
    'FL-11 orderBy documentId() startAt odd on group',
    (s) => s.fs.query(s.grp, s.fs.orderBy(s.fs.documentId()), s.fs.startAt('a')),
  ],

  // FL-12
  ['FL-12 limit(0)', (s) => s.fs.limit(0)],
  ['FL-12 limit(-1)', (s) => s.fs.limit(-1)],
  ['FL-12 limitToLast(0)', (s) => s.fs.limitToLast(0)],
  ['FL-12 limitToLast(-1)', (s) => s.fs.limitToLast(-1)],

  // FL-15
  ['FL-15 where serverTimestamp() succeeds at where()', (s) => s.fs.where('a', '==', s.fs.serverTimestamp())],
  [
    'FL-15 query where serverTimestamp()',
    (s) => s.fs.query(s.col, s.fs.where('a', '==', s.fs.serverTimestamp())),
  ],
  [
    'FL-15 query where nested sentinel',
    (s) => s.fs.query(s.col, s.fs.where('a', '==', { x: s.fs.deleteField() })),
  ],
  [
    'FL-15 query startAt serverTimestamp()',
    (s) => s.fs.query(s.col, s.fs.orderBy('a'), s.fs.startAt(s.fs.serverTimestamp())),
  ],

  // FL-16
  ['FL-16 or()', (s) => s.fs.or()],
  ['FL-16 and()', (s) => s.fs.and()],
  ['FL-16 query(col, or())', (s) => s.fs.query(s.col, s.fs.or())],
  ['FL-16 or(limit(1))', (s) => s.fs.or(s.fs.limit(1))],
];

function makeUpstreamPlane(): ValidationPlane {
  const upApp = upstreamApp.initializeApp({ apiKey: 'k', projectId: 'p-1363-sv' }, `up-sv-${Math.random()}`);
  const db = upstreamFs.getFirestore(upApp);
  return {
    fs: upstreamFs,
    db,
    col: upstreamFs.collection(db, 'items'),
    grp: upstreamFs.collectionGroup(db, 'items'),
  };
}

async function verifyPlane(label: string, plane: ValidationPlane, up: ValidationPlane): Promise<void> {
  // 1. Synchronous construction checks (FL-8..FL-16, FL-19, FP-10, FP-11)
  for (const [caseName, run] of VALIDATION_CASES) {
    const expected = captureSync(() => run(up));
    const actual = captureSync(() => run(plane));
    expect({ plane: label, caseName, ...actual }).toEqual({ plane: label, caseName, ...expected });
  }

  // 2. FP-12: served refs extend exported Query, CollectionReference, DocumentReference classes
  const docRef = plane.fs.doc(plane.db, 'items/a');
  const builtQuery = plane.fs.query(plane.col, plane.fs.where('a', '==', 1));
  expect(plane.col instanceof CollectionReference).toBe(true);
  expect(plane.col instanceof Query).toBe(true);
  expect(builtQuery instanceof Query).toBe(true);
  expect(builtQuery instanceof CollectionReference).toBe(false);
  expect(plane.grp instanceof Query).toBe(true);
  expect(docRef instanceof DocumentReference).toBe(true);
  expect(Object.getPrototypeOf(plane.col)).toBe(CollectionReference.prototype);
  expect(Object.getPrototypeOf(CollectionReference.prototype)).toBe(Query.prototype);
  expect(Object.getPrototypeOf(builtQuery)).toBe(Query.prototype);
  expect(Object.getPrototypeOf(plane.grp)).toBe(Query.prototype);
  expect(Object.getPrototypeOf(docRef)).toBe(DocumentReference.prototype);

  // 3. FP-17 & FL-18: new FieldPath('a.b') literal field + snap.get invalid path FirebaseError
  const fpCol = plane.fs.collection(plane.db, 'fp17_items');
  await plane.fs.setDoc(plane.fs.doc(fpCol, 'd1'), { 'a.b': 'lit-1', a: { b: 'nested-1' } });
  await plane.fs.setDoc(plane.fs.doc(fpCol, 'd2'), { 'a.b': 'lit-2', a: { b: 'lit-1' } });

  const whereLit = await plane.fs.getDocs(
    plane.fs.query(fpCol, plane.fs.where(new FieldPath('a.b'), '==', 'lit-1')),
  );
  expect(whereLit.docs.map((d: any) => d.id)).toEqual(['d1']);

  const orderLit = await plane.fs.getDocs(
    plane.fs.query(fpCol, plane.fs.orderBy(new FieldPath('a.b'), 'desc')),
  );
  expect(orderLit.docs.map((d: any) => d.id)).toEqual(['d2', 'd1']);

  const doc1Snap = await plane.fs.getDoc(plane.fs.doc(fpCol, 'd1'));
  expect(doc1Snap.get(new FieldPath('a.b'))).toBe('lit-1');
  expect(doc1Snap.get('a.b')).toBe('nested-1');

  const pagedLit = await plane.fs.getDocs(
    plane.fs.query(fpCol, plane.fs.orderBy(new FieldPath('a.b'), 'asc'), plane.fs.startAfter(doc1Snap)),
  );
  expect(pagedLit.docs.map((d: any) => d.id)).toEqual(['d2']);

  let snapErr: unknown;
  try {
    doc1Snap.get('a..b');
  } catch (err) {
    snapErr = err;
  }
  expect(snapErr).toBeInstanceOf(FirebaseError);
  expect((snapErr as FirebaseError).code).toBe('invalid-argument');
  expect((snapErr as FirebaseError).message).toBe(
    "Function DocumentSnapshot.get() called with invalid data. Invalid field path (a..b). Paths must not be empty, begin with '.', end with '.', or contain '..'",
  );

  // 4. FL-29: onSnapshot delivers invalid-argument when disjunction limits are exceeded
  const thirtyOne = Array.from({ length: 31 }, (_, i) => i);
  const qTooMany = plane.fs.query(plane.col, plane.fs.where('a', 'in', thirtyOne));
  await expect(plane.fs.getDocs(qTooMany)).rejects.toMatchObject({ code: 'invalid-argument' });
  const listenErr = await new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => {
      unsub();
      reject(new Error(`[${label}] onSnapshot did not deliver invalid-argument error within timeout`));
    }, 1500);
    const unsub = plane.fs.onSnapshot(
      qTooMany,
      () => {
        clearTimeout(timer);
        unsub();
        reject(new Error(`[${label}] onSnapshot unexpectedly delivered a snapshot`));
      },
      (err: unknown) => {
        clearTimeout(timer);
        unsub();
        resolve(err);
      },
    );
  });
  expect(listenErr).toBeInstanceOf(FirebaseError);
  expect((listenErr as FirebaseError).code).toBe('invalid-argument');
}

describe('Firestore served query construction validation (#1363)', () => {
  afterEach(async () => {
    await Promise.all(upstreamApp.getApps().map((app) => upstreamApp.deleteApp(app).catch(() => {})));
  });

  it('matches upstream validation, instanceof prototypes, FieldPath literal dots, and listen disjunction limits on SharedWorker plane', async () => {
    const up = makeUpstreamPlane();
    const ctx = await makeHostCtx();
    setRules(ctx.sandbox, OPEN_RULES);
    const { db } = connectClientToHost(ctx, 'worker://query-validation-1363');
    const servedFs = { ...workerClient, documentId, FieldPath };
    try {
      await verifyPlane(
        'shared-worker',
        {
          fs: servedFs,
          db,
          col: workerClient.collection(db, 'items'),
          grp: workerClient.collectionGroup(db, 'items'),
        },
        up,
      );
    } finally {
      ctx.sandbox.dispose();
    }
  });

  it('matches upstream validation, instanceof prototypes, FieldPath literal dots, and listen disjunction limits on Node host plane', async () => {
    const up = makeUpstreamPlane();
    const hosted = await hostedFirestoreContext();
    await verifyPlane(
      'node-host',
      {
        fs: hosted.fs,
        db: hosted.db,
        col: hosted.fs.collection(hosted.db, 'items'),
        grp: hosted.fs.collectionGroup(hosted.db, 'items'),
      },
      up,
    );
  });
});
