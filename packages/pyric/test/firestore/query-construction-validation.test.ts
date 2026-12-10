/**
 * Differential query construction validation tests comparing `pyric/firestore`
 * offline against upstream `firebase/firestore` (#1363):
 * FL-8, FL-9, FL-10, FL-11, FL-12, FL-15, FL-16, FL-17, FL-18, FL-19, FL-29,
 * FP-12, and FP-17.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import * as upstreamApp from 'firebase/app';
import * as upstreamFs from 'firebase/firestore';
import { FirebaseError } from 'pyric/app';
import { initializeSandbox } from 'pyric/sandbox';
import { setRules } from 'pyric/sandbox/firestore';
import * as pyricFs from 'pyric/firestore';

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

interface QueryApi {
  readonly collection: typeof pyricFs.collection;
  readonly collectionGroup: typeof pyricFs.collectionGroup;
  readonly doc: typeof pyricFs.doc;
  readonly query: typeof pyricFs.query;
  readonly where: typeof pyricFs.where;
  readonly orderBy: typeof pyricFs.orderBy;
  readonly limit: typeof pyricFs.limit;
  readonly limitToLast: typeof pyricFs.limitToLast;
  readonly startAt: typeof pyricFs.startAt;
  readonly startAfter: typeof pyricFs.startAfter;
  readonly endAt: typeof pyricFs.endAt;
  readonly endBefore: typeof pyricFs.endBefore;
  readonly or: typeof pyricFs.or;
  readonly and: typeof pyricFs.and;
  readonly documentId: typeof pyricFs.documentId;
  readonly FieldPath: typeof pyricFs.FieldPath;
  readonly serverTimestamp: typeof pyricFs.serverTimestamp;
  readonly deleteField: typeof pyricFs.deleteField;
  readonly increment: typeof pyricFs.increment;
  readonly arrayUnion: typeof pyricFs.arrayUnion;
  readonly arrayRemove: typeof pyricFs.arrayRemove;
}

interface ValidationSubject {
  readonly fs: QueryApi;
  readonly db: unknown;
  readonly col: unknown;
  readonly grp: unknown;
}

const VALIDATION_CASES: ReadonlyArray<readonly [string, (s: ValidationSubject) => unknown]> = [
  // FL-8: empty & non-array disjunctive filter operands
  ['FL-8 where in [] succeeds at where()', (s) => s.fs.where('a', 'in', [])],
  ['FL-8 query in [] refuses', (s) => s.fs.query(s.col as never, s.fs.where('a', 'in', []))],
  ['FL-8 query not-in [] refuses', (s) => s.fs.query(s.col as never, s.fs.where('a', 'not-in', []))],
  [
    'FL-8 query array-contains-any [] refuses',
    (s) => s.fs.query(s.col as never, s.fs.where('a', 'array-contains-any', [])),
  ],
  [
    'FL-8 query in non-array refuses',
    (s) => s.fs.query(s.col as never, s.fs.where('a', 'in', 'not-array')),
  ],
  [
    'FL-8 query or(where in []) refuses',
    (s) => s.fs.query(s.col as never, s.fs.or(s.fs.where('a', 'in', []))),
  ],

  // FL-9: conflicting operators & invalid comparison/cursor combinations
  [
    'FL-9 two != filters',
    (s) => s.fs.query(s.col as never, s.fs.where('a', '!=', 1), s.fs.where('b', '!=', 2)),
  ],
  [
    'FL-9 two not-in filters',
    (s) => s.fs.query(s.col as never, s.fs.where('a', 'not-in', [1]), s.fs.where('b', 'not-in', [2])),
  ],
  [
    'FL-9 != then not-in',
    (s) => s.fs.query(s.col as never, s.fs.where('a', '!=', 1), s.fs.where('b', 'not-in', [2])),
  ],
  [
    'FL-9 not-in then !=',
    (s) => s.fs.query(s.col as never, s.fs.where('a', 'not-in', [1]), s.fs.where('b', '!=', 2)),
  ],
  [
    'FL-9 in then not-in',
    (s) => s.fs.query(s.col as never, s.fs.where('a', 'in', [1]), s.fs.where('b', 'not-in', [2])),
  ],
  [
    'FL-9 not-in then array-contains-any',
    (s) =>
      s.fs.query(
        s.col as never,
        s.fs.where('a', 'not-in', [1]),
        s.fs.where('b', 'array-contains-any', [2]),
      ),
  ],
  [
    'FL-9 chained query two not-in filters',
    (s) =>
      s.fs.query(
        s.fs.query(s.col as never, s.fs.where('a', 'not-in', [1])),
        s.fs.where('b', 'not-in', [2]),
      ),
  ],
  [
    'FL-9 composite and(not-in, !=)',
    (s) =>
      s.fs.query(
        s.col as never,
        s.fs.and(s.fs.where('a', 'not-in', [1]), s.fs.where('b', '!=', 2)),
      ),
  ],
  [
    'FL-9 composite or(not-in, in)',
    (s) =>
      s.fs.query(
        s.col as never,
        s.fs.or(s.fs.where('a', 'not-in', [1]), s.fs.where('b', 'in', [2])),
      ),
  ],
  ['FL-9 range < null', (s) => s.fs.query(s.col as never, s.fs.where('a', '<', null))],
  ['FL-9 range < NaN', (s) => s.fs.query(s.col as never, s.fs.where('a', '<', Number.NaN))],
  [
    'FL-9 startAt more args than orderBy',
    (s) => s.fs.query(s.col as never, s.fs.orderBy('a'), s.fs.startAt(1, 2)),
  ],
  ['FL-9 startAt with no orderBy', (s) => s.fs.query(s.col as never, s.fs.startAt(1))],
  [
    'FL-9 startAt with empty args',
    (s) => s.fs.query(s.col as never, s.fs.orderBy('a'), s.fs.startAt()),
  ],

  // FL-10: invalid field paths synchronously at where() and orderBy()
  ['FL-10 where empty string', (s) => s.fs.where('', '==', 1)],
  ['FL-10 where double dot', (s) => s.fs.where('a..b', '==', 1)],
  ['FL-10 where leading dot', (s) => s.fs.where('.a', '==', 1)],
  ['FL-10 where trailing dot', (s) => s.fs.where('a.', '==', 1)],
  ['FL-10 where tilde', (s) => s.fs.where('a~b', '==', 1)],
  ['FL-10 where star', (s) => s.fs.where('a*b', '==', 1)],
  ['FL-10 where slash', (s) => s.fs.where('a/b', '==', 1)],
  ['FL-10 where open bracket', (s) => s.fs.where('a[b', '==', 1)],
  ['FL-10 where close bracket', (s) => s.fs.where('a]b', '==', 1)],
  ['FL-10 orderBy double dot', (s) => s.fs.orderBy('a..b')],
  ['FL-10 orderBy slash', (s) => s.fs.orderBy('a/b')],

  // FL-11: documentId() operand and cursor checks
  [
    'FL-11 where documentId() number',
    (s) => s.fs.query(s.col as never, s.fs.where(s.fs.documentId(), '==', 123)),
  ],
  [
    'FL-11 where documentId() empty string',
    (s) => s.fs.query(s.col as never, s.fs.where(s.fs.documentId(), '==', '')),
  ],
  [
    'FL-11 where documentId() slash on collection',
    (s) => s.fs.query(s.col as never, s.fs.where(s.fs.documentId(), '==', 'a/b')),
  ],
  [
    'FL-11 where documentId() odd segments on collectionGroup',
    (s) => s.fs.query(s.grp as never, s.fs.where(s.fs.documentId(), '==', 'a')),
  ],
  [
    'FL-11 where documentId() 3 segments on collectionGroup',
    (s) => s.fs.query(s.grp as never, s.fs.where(s.fs.documentId(), '==', 'a/b/c')),
  ],
  [
    'FL-11 where documentId() even segments on collectionGroup succeeds',
    (s) => s.fs.query(s.grp as never, s.fs.where(s.fs.documentId(), '==', 'items/a')),
  ],
  [
    'FL-11 where documentId() in invalid element',
    (s) => s.fs.query(s.col as never, s.fs.where(s.fs.documentId(), 'in', [123])),
  ],
  [
    'FL-11 where documentId() in slash on collection',
    (s) => s.fs.query(s.col as never, s.fs.where(s.fs.documentId(), 'in', ['a/b'])),
  ],
  [
    'FL-11 where documentId() in odd on collectionGroup',
    (s) => s.fs.query(s.grp as never, s.fs.where(s.fs.documentId(), 'in', ['a'])),
  ],
  [
    'FL-11 where documentId() array-contains refused',
    (s) => s.fs.query(s.col as never, s.fs.where(s.fs.documentId(), 'array-contains', 'a')),
  ],
  [
    'FL-11 where documentId() array-contains-any refused',
    (s) => s.fs.query(s.col as never, s.fs.where(s.fs.documentId(), 'array-contains-any', ['a'])),
  ],
  [
    'FL-11 orderBy documentId() startAt number',
    (s) => s.fs.query(s.col as never, s.fs.orderBy(s.fs.documentId()), s.fs.startAt(123)),
  ],
  [
    'FL-11 orderBy documentId() startAt slash on collection',
    (s) => s.fs.query(s.col as never, s.fs.orderBy(s.fs.documentId()), s.fs.startAt('a/b')),
  ],
  [
    'FL-11 orderBy documentId() startAt empty string on collection',
    (s) => s.fs.query(s.col as never, s.fs.orderBy(s.fs.documentId()), s.fs.startAt('')),
  ],
  [
    'FL-11 orderBy documentId() startAt odd on collectionGroup',
    (s) => s.fs.query(s.grp as never, s.fs.orderBy(s.fs.documentId()), s.fs.startAt('a')),
  ],

  // FL-12: non-positive limit & limitToLast
  ['FL-12 limit(0)', (s) => s.fs.limit(0)],
  ['FL-12 limit(-1)', (s) => s.fs.limit(-1)],
  ['FL-12 limitToLast(0)', (s) => s.fs.limitToLast(0)],
  ['FL-12 limitToLast(-1)', (s) => s.fs.limitToLast(-1)],

  // FL-15: sentinels as query/cursor operands
  ['FL-15 where serverTimestamp() succeeds at where()', (s) => s.fs.where('a', '==', s.fs.serverTimestamp())],
  [
    'FL-15 query where serverTimestamp()',
    (s) => s.fs.query(s.col as never, s.fs.where('a', '==', s.fs.serverTimestamp())),
  ],
  [
    'FL-15 query where deleteField()',
    (s) => s.fs.query(s.col as never, s.fs.where('a', '==', s.fs.deleteField())),
  ],
  [
    'FL-15 query where increment(1)',
    (s) => s.fs.query(s.col as never, s.fs.where('a', '==', s.fs.increment(1))),
  ],
  [
    'FL-15 query where arrayUnion(1)',
    (s) => s.fs.query(s.col as never, s.fs.where('a', '==', s.fs.arrayUnion(1))),
  ],
  [
    'FL-15 query where arrayRemove(1)',
    (s) => s.fs.query(s.col as never, s.fs.where('a', '==', s.fs.arrayRemove(1))),
  ],
  [
    'FL-15 query where nested map sentinel',
    (s) => s.fs.query(s.col as never, s.fs.where('a', '==', { x: s.fs.serverTimestamp() })),
  ],
  [
    'FL-15 query startAt serverTimestamp()',
    (s) => s.fs.query(s.col as never, s.fs.orderBy('a'), s.fs.startAt(s.fs.serverTimestamp())),
  ],

  // FL-16: empty or()/and() & non-filter composite args
  ['FL-16 or() empty', (s) => s.fs.or()],
  ['FL-16 and() empty', (s) => s.fs.and()],
  ['FL-16 query(col, or())', (s) => s.fs.query(s.col as never, s.fs.or())],
  ['FL-16 query(col, and())', (s) => s.fs.query(s.col as never, s.fs.and())],
  ['FL-16 or(limit(1))', (s) => s.fs.or(s.fs.limit(1) as never)],
  [
    'FL-16 query(col, where, or)',
    (s) => s.fs.query(s.col as never, s.fs.where('a', '==', 1), s.fs.or(s.fs.where('b', '==', 2))),
  ],
];

describe('Firestore in-page query construction validation (#1363)', () => {
  afterEach(async () => {
    await Promise.all(upstreamApp.getApps().map((app) => upstreamApp.deleteApp(app).catch(() => {})));
  });

  it('matches upstream firebase/firestore synchronous validation codes and messages (FL-8..FL-16, FL-19)', () => {
    const upApp = upstreamApp.initializeApp({ apiKey: 'k', projectId: 'p-1363' }, 'up-1363-inpage');
    const upDb = upstreamFs.getFirestore(upApp);
    const upSubject: ValidationSubject = {
      fs: upstreamFs as unknown as QueryApi,
      db: upDb,
      col: upstreamFs.collection(upDb, 'items'),
      grp: upstreamFs.collectionGroup(upDb, 'items'),
    };

    const sandbox = initializeSandbox();
    setRules(sandbox, OPEN_RULES);
    const ipDb = pyricFs.getFirestore(sandbox);
    const ipSubject: ValidationSubject = {
      fs: pyricFs as unknown as QueryApi,
      db: ipDb,
      col: pyricFs.collection(ipDb, 'items'),
      grp: pyricFs.collectionGroup(ipDb, 'items'),
    };

    try {
      for (const [label, run] of VALIDATION_CASES) {
        const expected = captureSync(() => run(upSubject));
        const actual = captureSync(() => run(ipSubject));
        expect({ label, ...actual }).toEqual({ label, ...expected });
      }
    } finally {
      sandbox.dispose();
    }
  });

  it('exposes exact .type on all query constraints including startAfter and endBefore (FL-17)', () => {
    const expected = {
      where: upstreamFs.where('a', '==', 1).type,
      orderBy: upstreamFs.orderBy('a').type,
      limit: upstreamFs.limit(1).type,
      limitToLast: upstreamFs.limitToLast(1).type,
      startAt: upstreamFs.startAt(1).type,
      startAfter: upstreamFs.startAfter(1).type,
      endAt: upstreamFs.endAt(1).type,
      endBefore: upstreamFs.endBefore(1).type,
      or: upstreamFs.or().type,
      and: upstreamFs.and().type,
    };
    const actual = {
      where: pyricFs.where('a', '==', 1).type,
      orderBy: pyricFs.orderBy('a').type,
      limit: pyricFs.limit(1).type,
      limitToLast: pyricFs.limitToLast(1).type,
      startAt: pyricFs.startAt(1).type,
      startAfter: pyricFs.startAfter(1).type,
      endAt: pyricFs.endAt(1).type,
      endBefore: pyricFs.endBefore(1).type,
      or: pyricFs.or().type,
      and: pyricFs.and().type,
    };
    expect(actual).toEqual(expected);
  });

  it('throws FirebaseError with SDK text for DocumentSnapshot.get invalid paths across getDoc, getDocs, and onSnapshot (FL-18)', async () => {
    const sandbox = initializeSandbox();
    setRules(sandbox, OPEN_RULES);
    const db = pyricFs.getFirestore(sandbox);
    try {
      await pyricFs.setDoc(pyricFs.doc(db, 'docs/d1'), { a: { b: 1 }, 'a.b': 'lit' });
      const docSnap = await pyricFs.getDoc(pyricFs.doc(db, 'docs/d1'));
      const querySnap = await pyricFs.getDocs(pyricFs.collection(db, 'docs'));
      const listenerSnap = await new Promise<pyricFs.DocumentSnapshot>((resolve, reject) => {
        const unsub = pyricFs.onSnapshot(
          pyricFs.doc(db, 'docs/d1'),
          (snap) => {
            unsub();
            resolve(snap as pyricFs.DocumentSnapshot);
          },
          reject,
        );
      });

      const expectedDotErr =
        "Function DocumentSnapshot.get() called with invalid data. Invalid field path (a..b). Paths must not be empty, begin with '.', end with '.', or contain '..'";
      const expectedSlashErr =
        "Function DocumentSnapshot.get() called with invalid data. Invalid field path (a/b). Paths must not contain '~', '*', '/', '[', or ']'";

      for (const snap of [docSnap, querySnap.docs[0]!, listenerSnap]) {
        let dotErr: unknown;
        try {
          snap.get('a..b');
        } catch (err) {
          dotErr = err;
        }
        expect(dotErr).toBeInstanceOf(FirebaseError);
        expect((dotErr as FirebaseError).code).toBe('invalid-argument');
        expect((dotErr as FirebaseError).message).toBe(expectedDotErr);

        let slashErr: unknown;
        try {
          snap.get('a/b');
        } catch (err) {
          slashErr = err;
        }
        expect(slashErr).toBeInstanceOf(FirebaseError);
        expect((slashErr as FirebaseError).code).toBe('invalid-argument');
        expect((slashErr as FirebaseError).message).toBe(expectedSlashErr);
      }
    } finally {
      sandbox.dispose();
    }
  });

  it('maintains CollectionReference extends Query prototype hierarchy (FP-12)', () => {
    expect(Object.getPrototypeOf(pyricFs.CollectionReference.prototype)).toBe(pyricFs.Query.prototype);
  });

  it('delivers invalid-argument to onSnapshot error callback when server disjunction limits are exceeded (FL-29)', async () => {
    const sandbox = initializeSandbox();
    setRules(sandbox, OPEN_RULES);
    const db = pyricFs.getFirestore(sandbox);
    const col = pyricFs.collection(db, 'items');
    try {
      const thirtyOne = Array.from({ length: 31 }, (_, i) => i);
      const eleven = Array.from({ length: 11 }, (_, i) => i);
      const sixA = Array.from({ length: 6 }, (_, i) => i);
      const sixB = Array.from({ length: 6 }, (_, i) => i);

      const cases = [
        pyricFs.query(col, pyricFs.where('a', 'in', thirtyOne)),
        pyricFs.query(col, pyricFs.where('a', 'not-in', eleven)),
        pyricFs.query(col, pyricFs.where('a', 'array-contains-any', thirtyOne)),
        pyricFs.query(col, pyricFs.or(...thirtyOne.map((n) => pyricFs.where('a', '==', n)))),
        pyricFs.query(col, pyricFs.where('a', 'in', sixA), pyricFs.where('b', 'in', sixB)),
      ];

      for (const q of cases) {
        await expect(pyricFs.getDocs(q)).rejects.toMatchObject({ code: 'invalid-argument' });
        const listenErr = await new Promise<unknown>((resolve, reject) => {
          const timer = setTimeout(() => {
            unsub();
            reject(new Error('onSnapshot did not deliver invalid-argument error within timeout'));
          }, 1000);
          const unsub = pyricFs.onSnapshot(
            q,
            () => {
              clearTimeout(timer);
              unsub();
              reject(new Error('onSnapshot unexpectedly delivered a snapshot'));
            },
            (err) => {
              clearTimeout(timer);
              unsub();
              resolve(err);
            },
          );
        });
        expect(listenErr).toBeInstanceOf(FirebaseError);
        expect((listenErr as FirebaseError).code).toBe('invalid-argument');
      }
    } finally {
      sandbox.dispose();
    }
  });
});
