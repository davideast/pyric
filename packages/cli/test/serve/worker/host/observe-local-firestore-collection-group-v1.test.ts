import 'fake-indexeddb/auto';
import { describe, expect, it } from 'bun:test';
import { parseToAST } from 'pyric/rules/internal';
import { getFirestore } from 'pyric/firestore';
import { initializeSandbox } from 'pyric/sandbox';
import type { HostCtx } from '../../../../src/serve/worker/host.js';
import { firestoreVerdict } from '../../../../src/serve/worker/host/observe-local-firestore.js';
import { projectCollectionGroupRules } from '../../../../src/serve/worker/host/observe-local-firestore-values.js';
import { deployFirestoreRulesToHost } from '../../../../src/serve/worker/host/rules.js';
import type { PyricVerifyFixture } from '../../../../src/verify/fixture.js';
import { verifyLiveFirestoreCalls } from '../../../../src/verify/firestore-live-verify.js';

const OK = { status: 'ok' } as const;
const DENIED = { status: 'error', code: 'permission-denied' } as const;

function rulesFor(header: string, block: string): string {
  return `${header}service cloud.firestore {
  match /databases/{database}/documents {
    ${block}
  }
}`;
}

function makeHostCtx(instanceId: string): HostCtx {
  const sandbox = initializeSandbox();
  return {
    db: getFirestore(sandbox),
    sandbox,
    instanceId,
    subs: new Map(),
    rtdbProjectId: 'demo-project',
  };
}

describe('observe-local-firestore collection-group rules_version gate (#1440)', () => {
  const v1Headers = [
    { label: 'omitted rules_version', header: '' },
    { label: "rules_version = '1'", header: "rules_version = '1';\n" },
  ] as const;

  const groupShapes = [
    { label: 'whole-database glob', block: 'match /{document=**} { allow read: if true; }' },
    { label: 'collection-group glob', block: 'match /{path=**}/landmarks/{id} { allow read: if true; }' },
  ] as const;

  it('denies collection-group queries in projectCollectionGroupRules and firestoreVerdict under rules_version 1 or omitted rules_version', () => {
    for (const { label: versionLabel, header } of v1Headers) {
      for (const { label: shapeLabel, block } of groupShapes) {
        const source = rulesFor(header, block);
        const ast = parseToAST(source)!;
        expect(projectCollectionGroupRules(ast, 'landmarks')).toBeNull();

        const ctx = makeHostCtx(`fs-v1-cg-${versionLabel}-${shapeLabel}`);
        const deployed = deployFirestoreRulesToHost(ctx, source);
        if (shapeLabel === 'collection-group glob') {
          // Version 1 rules refuse mid-path recursive wildcards at compile time.
          expect(deployed.ok).toBe(false);
          continue;
        }
        expect(deployed.ok).toBe(true);
        expect(
          firestoreVerdict(
            ctx,
            {
              service: 'firestore',
              method: 'getDocs',
              path: 'landmarks',
              query: { scope: 'collection-group' },
              at: 10,
              outcome: DENIED,
            },
            'list',
          ),
        ).toEqual({ result: 'deny' });
      }
    }
  });

  it('still allows single-document get under v1 whole-database glob while denying collection-group list', () => {
    const source = rulesFor("rules_version = '1';\n", 'match /{document=**} { allow read: if true; }');
    const ctx = makeHostCtx('fs-v1-single-get');
    expect(deployFirestoreRulesToHost(ctx, source).ok).toBe(true);

    expect(
      firestoreVerdict(
        ctx,
        {
          service: 'firestore',
          method: 'getDoc',
          path: 'cities/SF',
          at: 11,
          outcome: OK,
        },
        'get',
      ),
    ).toMatchObject({ result: 'allow' });

    expect(
      firestoreVerdict(
        ctx,
        {
          service: 'firestore',
          method: 'getDocs',
          path: 'landmarks',
          query: { scope: 'collection-group' },
          at: 12,
          outcome: DENIED,
        },
        'list',
      ),
    ).toEqual({ result: 'deny' });
  });

  it('continues to project and allow collection-group queries under rules_version 2 and 2+modules', () => {
    for (const version of ['2', '2+modules']) {
      const source = rulesFor(
        `rules_version = '${version}';\n`,
        'match /{path=**}/landmarks/{id} { allow read: if true; }',
      );
      expect(projectCollectionGroupRules(parseToAST(source)!, 'landmarks')).not.toBeNull();
    }

    const v2Source = rulesFor("rules_version = '2';\n", 'match /{path=**}/landmarks/{id} { allow read: if true; }');
    const ctx = makeHostCtx('fs-v2-cg');
    expect(deployFirestoreRulesToHost(ctx, v2Source).ok).toBe(true);

    expect(
      firestoreVerdict(
        ctx,
        {
          service: 'firestore',
          method: 'getDocs',
          path: 'landmarks',
          query: { scope: 'collection-group' },
          at: 20,
          outcome: OK,
        },
        'list',
      ),
    ).toMatchObject({ result: 'allow' });
  });

  it('agrees with production denials in verifyLiveFirestoreCalls for v1 collection-group reads', () => {
    const fixture: PyricVerifyFixture = {
      schemaVersion: 1,
      events: [
        {
          id: 'ev-1',
          kind: 'operation',
          service: 'firestore',
          method: 'getDocs',
          path: 'landmarks',
          at: 30,
          origin: 'client',
          rulesDisposition: { kind: 'not-evaluated', reason: 'external-execution' },
          request: { query: { scope: 'collection-group' } },
          production: { outcome: DENIED },
        },
      ],
    };

    for (const { header } of v1Headers) {
      const source = rulesFor(header, 'match /{document=**} { allow read: if true; }');
      const result = verifyLiveFirestoreCalls(fixture, source);
      expect(result.checkedEvents).toBe(1);
      expect(result.divergences).toEqual([]);
    }
  });
});
