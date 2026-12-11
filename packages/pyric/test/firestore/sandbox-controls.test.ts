import { describe, expect, it } from 'bun:test';

import { doc, getDoc, getFirestore, onSnapshot } from 'pyric/firestore';
import {
  initializeSandbox,
} from 'pyric/sandbox';
import * as sandboxApi from 'pyric/sandbox';
import {
  inspect,
  seedDocuments,
  setRules,
  snapshotDocuments,
} from 'pyric/sandbox/firestore';
import { getDatabase, onValue, ref as dbRef, sandbox as rtdbSandbox } from '../../src/database/index.js';

const READ_ALL = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} {
      allow read: if true;
    }
  }
}`;

const DENY_ALL = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} {
      allow read, write: if false;
    }
  }
}`;

const tick = (): Promise<void> =>
  new Promise((resolve) => queueMicrotask(() => resolve()));

describe('pyric/sandbox/firestore', () => {
  it('keeps Firestore inspection off the central sandbox surface', () => {
    expect('inspectSandbox' in sandboxApi).toBe(false);
  });

  it('loads rules and bulk-seeds documents through the owning Sandbox', async () => {
    const sandbox = initializeSandbox();
    const db = getFirestore(sandbox);

    expect(setRules(sandbox, READ_ALL).warnings.map((finding) => finding.rule)).toEqual([
      'RECURSIVE_WILDCARD_OPEN',
    ]);
    expect(
      seedDocuments(sandbox, {
        'users/alice': { name: 'Alice' },
        'users/bob': { name: 'Bob' },
      }).warnings.map((finding) => finding.rule),
    ).toEqual(['RECURSIVE_WILDCARD_OPEN']);

    expect((await getDoc(doc(db, 'users/alice'))).data()).toEqual({
      name: 'Alice',
    });
    expect(snapshotDocuments(sandbox)).toEqual({
      'users/alice': { name: 'Alice' },
      'users/bob': { name: 'Bob' },
    });
  });

  it('snapshots Firestore without snapshotting other sandbox services', () => {
    const sandbox = initializeSandbox();
    let otherServiceSnapshots = 0;
    sandbox.registerPersistableService('other', {
      snapshot() {
        otherServiceSnapshots++;
        return { value: 'unrelated' };
      },
      restore() {},
      subscribe() {
        return () => {};
      },
    });
    seedDocuments(sandbox, { 'users/alice': { name: 'Alice' } });

    expect(snapshotDocuments(sandbox)).toEqual({
      'users/alice': { name: 'Alice' },
    });
    expect(otherServiceSnapshots).toBe(0);

    expect(sandbox.snapshot().services).toEqual({
      other: { value: 'unrelated' },
    });
    expect(otherServiceSnapshots).toBe(1);
  });

  it('inspects rules, documents, and recent requests from the Sandbox', async () => {
    const sandbox = initializeSandbox();
    const db = getFirestore(sandbox);
    setRules(sandbox, DENY_ALL);
    seedDocuments(sandbox, {
      'users/alice': { name: 'Alice' },
      'posts/one': { title: 'One' },
    });

    await expect(getDoc(doc(db, 'users/alice'))).rejects.toMatchObject({
      code: 'permission-denied',
    });

    expect(inspect(sandbox, { recentEventLimit: 1 })).toEqual({
      rules: {
        source: DENY_ALL,
        sizeBytes: new TextEncoder().encode(DENY_ALL).byteLength,
        isEmpty: false,
        lint: {
          errors: 0,
          warnings: 0,
          info: 0,
          findings: [],
        },
      },
      documents: {
        totalCount: 2,
        byCollection: { users: 1, posts: 1 },
      },
      events: {
        totalCount: 1,
        recentDenials: [
          {
            path: 'users/alice',
            method: 'get',
            auth: null,
            debugMessage: undefined,
            rule: {
              verdict: 'deny',
              line: 5,
              col: 7,
              column: 7,
              file: 'firestore.rules',
              citation: 'firestore.rules:5:7',
              expression: 'false',
              expressionTrace: [
                {
                  source: 'false',
                  kind: 'literal',
                  parent: null,
                  value: false,
                },
              ],
            },
            reasons: ['Rule #0 (read,write) → deny', 'Simulated: DENY'],
          },
        ],
        recentRequests: [
          {
            path: 'users/alice',
            method: 'get',
            result: 'deny',
            auth: null,
          },
        ],
      },
    });
  });

  it('re-evaluates live listeners when rules are reloaded and keeps errored listeners terminal', async () => {
    const sandbox = initializeSandbox();
    const db = getFirestore(sandbox);
    setRules(sandbox, READ_ALL);
    seedDocuments(sandbox, { 'users/alice': { name: 'Alice' } });

    const snapshots: Array<unknown> = [];
    let resolveInitial!: (value: unknown) => void;
    const initial = new Promise<unknown>((resolve) => {
      resolveInitial = resolve;
    });
    let resolveDenied!: (code: string | undefined) => void;
    const denied = new Promise<string | undefined>((resolve) => {
      resolveDenied = resolve;
    });
    const unsubscribe = onSnapshot(
      doc(db, 'users/alice'),
      (snapshot) => {
        snapshots.push(snapshot.data());
        resolveInitial(snapshot.data());
      },
      (error) => resolveDenied((error as { code?: string }).code),
    );

    expect(await initial).toEqual({ name: 'Alice' });
    setRules(sandbox, DENY_ALL);
    expect(await denied).toBe('permission-denied');

    // Re-allowing rules must not revive an already-errored listener (FP-6).
    setRules(sandbox, READ_ALL);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(snapshots).toEqual([{ name: 'Alice' }]);
    unsubscribe();

    // A fresh subscription sees the newly allowed document.
    const fresh = await new Promise<unknown>((resolve, reject) => {
      const stop = onSnapshot(
        doc(db, 'users/alice'),
        (snapshot) => {
          stop();
          resolve(snapshot.data());
        },
        reject,
      );
    });
    expect(fresh).toEqual({ name: 'Alice' });
  });

  it('applies controls only to the Sandbox passed to the operation', async () => {
    const first = initializeSandbox();
    const second = initializeSandbox();
    setRules(first, READ_ALL);
    setRules(second, READ_ALL);
    seedDocuments(first, { 'users/alice': { owner: 'first' } });
    seedDocuments(second, { 'users/alice': { owner: 'second' } });

    expect(
      (await getDoc(doc(getFirestore(first), 'users/alice'))).data(),
    ).toEqual({ owner: 'first' });
    expect(
      (await getDoc(doc(getFirestore(second), 'users/alice'))).data(),
    ).toEqual({ owner: 'second' });
  });

  it('preserves bulk seed replacement without synthesizing events or listener callbacks', async () => {
    const sandbox = initializeSandbox();
    const db = getFirestore(sandbox);
    setRules(sandbox, READ_ALL);
    seedDocuments(sandbox, { 'users/alice': { name: 'Alice' } });

    const snapshots: Array<unknown> = [];
    const events: Array<unknown> = [];
    const unsubscribeSnapshot = onSnapshot(doc(db, 'users/alice'), (snapshot) => {
      snapshots.push(snapshot.data());
    });
    const unsubscribeEvents = sandbox.onEvent((event) => events.push(event));
    await tick();
    expect(snapshots).toEqual([{ name: 'Alice' }]);
    const eventsBeforeSecondSeed = [...events];
    const historyBeforeSecondSeed = sandbox.history();

    seedDocuments(sandbox, { 'users/bob': { name: 'Bob' } });
    await tick();

    expect(snapshotDocuments(sandbox)).toEqual({
      'users/bob': { name: 'Bob' },
    });
    expect(snapshots).toEqual([{ name: 'Alice' }]);
    expect(events).toEqual(eventsBeforeSecondSeed);
    expect(sandbox.history()).toEqual(historyBeforeSecondSeed);

    unsubscribeEvents();
    unsubscribeSnapshot();
  });

  it('includes RTDB operation and listener denials in inspect() reports', async () => {
    const sandbox = initializeSandbox();
    const db = getDatabase(sandbox.withAuth({ uid: 'bob' }));
    rtdbSandbox.setRules(db, {
      rules: {
        rooms: {
          '.read': 'false',
        },
      },
    });

    try {
      onValue(dbRef(db, 'rooms/r1'), () => {}, () => {});
    } catch {
      // expected permission denial
    }
    await new Promise((resolve) => setTimeout(resolve, 50));

    const report = inspect(sandbox, { recentEventLimit: 10 });
    const listenerDenials = report.events.recentDenials.filter((d) => d.path === '/rooms/r1' || d.path === 'rooms/r1');
    expect(listenerDenials.length).toBeGreaterThan(0);
  });

  it('counts prototype-named top-level collections without prototype corruption', () => {
    const sandbox = initializeSandbox();
    seedDocuments(sandbox, {
      'toString/d1': { n: 1 },
      'constructor/d2': { n: 2 },
      '__proto__/d3': { n: 3 },
      'valueOf/d4': { n: 4 },
      'hasOwnProperty/d5': { n: 5 },
      'items/d6': { n: 6 },
    });

    const report = inspect(sandbox);
    expect(report.documents.totalCount).toBe(6);
    expect(Reflect.get(report.documents.byCollection, 'toString')).toBe(1);
    expect(Reflect.get(report.documents.byCollection, 'constructor')).toBe(1);
    expect(Reflect.get(report.documents.byCollection, 'valueOf')).toBe(1);
    expect(Reflect.get(report.documents.byCollection, 'hasOwnProperty')).toBe(1);
    expect(report.documents.byCollection.items).toBe(1);
    expect(Object.hasOwn(report.documents.byCollection, '__proto__')).toBe(true);
    expect(Reflect.get(report.documents.byCollection, '__proto__')).toBe(1);
  });
});
