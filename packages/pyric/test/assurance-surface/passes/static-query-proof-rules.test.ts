import { describe, expect, it } from 'bun:test';
import { parseToAST, SimulateFirestoreRulesHandler } from '@pyric/rules/internal';
import { extractSdkUsage } from '../../../src/assurance-surface/code/usage-index.js';
import { concretizeQueryTarget } from '../../../src/assurance-surface/passes/static-query-proof-args.js';
import { evaluateCandidateArm } from '../../../src/assurance-surface/passes/static-query-proof-eval.js';
import { inspectRetainedRules } from '../../../src/assurance-surface/passes/static-query-proof-inspection.js';
import {
  normalizeDatabaseRootAst,
  projectCollectionGroupAst,
} from '../../../src/assurance-surface/passes/static-query-proof-rules.js';
import { collectOptimisticFieldScalars } from '../../../src/assurance-surface/passes/static-query-proof-scalars.js';

describe('static-query-proof-rules', () => {
  it('normalizes literal named-database root matches only when matching resourceId', () => {
    const ast = parseToAST(`rules_version = '2';
service cloud.firestore {
  match /databases/analytics/documents {
    match /events/{id} {
      allow list: if true;
    }
  }
}`)!;
    const matching = normalizeDatabaseRootAst(ast, 'analytics');
    expect(matching.service.match.path.segments[1]).toEqual({
      type: 'literal',
      value: '(default)',
    });

    const nonMatching = normalizeDatabaseRootAst(ast, 'other-db');
    expect(nonMatching.service.match.path.segments[1]).toEqual({
      type: 'literal',
      value: 'analytics',
    });

    const wildcardAst = parseToAST(`rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    function matchesShadowedParam(database) {
      return database == '(default)';
    }
    match /events/{id} {
      allow list: if database == 'secondary' && matchesShadowedParam('(default)');
    }
    match /shadowed/{database} {
      allow list: if database == 'doc-1';
    }
  }
}`)!;
    const boundSecondary = normalizeDatabaseRootAst(wildcardAst, 'secondary');
    expect(boundSecondary.service.match.path.segments[1]).toEqual({
      type: 'literal',
      value: '(default)',
    });
  });

  it('projects path-invariant collection-group list rules and drops path-dependent rules', () => {
    const validGroup = parseToAST(`rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    function isSignedIn() {
      return request.auth != null;
    }
    match /orgs/{orgId}/tasks/{taskId} {
      allow list: if true;
    }
    match /{path=**}/tasks/{taskId} {
      allow list: if isSignedIn() && resource.data.assigneeId == request.auth.uid;
    }
  }
}`)!;
    const projected = projectCollectionGroupAst(validGroup, 'tasks');
    expect(projected).not.toBeNull();
    expect(projected!.service.match.children.length).toBe(1);

    const pathDependent = parseToAST(`rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{path=**}/tasks/{taskId} {
      allow list: if request.auth.uid == taskId;
    }
  }
}`)!;
    expect(projectCollectionGroupAst(pathDependent, 'tasks')).toBeNull();
  });

  it('rejects collection-group projection and static proof under rules_version 1 or omitted rules_version (#1440)', () => {
    const simulator = new SimulateFirestoreRulesHandler();
    const usage = extractSdkUsage({
      root: '/app',
      files: {
        'src/landmarks.ts': `
          import { collectionGroup, getDocs, getFirestore } from 'firebase/firestore';
          const db = getFirestore();
          export async function run() {
            await getDocs(collectionGroup(db, 'landmarks'));
          }
        `,
      },
    });
    const target = concretizeQueryTarget(usage.refs[0]!)!;

    for (const header of ['', "rules_version = '1';\n"]) {
      for (const block of [
        'match /{document=**} { allow read: if true; }',
        'match /{path=**}/landmarks/{id} { allow read: if true; }',
      ]) {
        const source = `${header}service cloud.firestore {
  match /databases/{database}/documents {
    ${block}
  }
}`;
        const ast = parseToAST(source)!;
        expect(projectCollectionGroupAst(ast, 'landmarks')).toBeNull();
        const failure = evaluateCandidateArm(
          simulator,
          { source, file: 'firestore.rules', ast },
          target,
          [],
        );
        expect(failure?.kind).toBe('no-group-rule');
      }
    }

    for (const version of ['2', '2+modules']) {
      const source = `rules_version = '${version}';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{path=**}/landmarks/{id} { allow read: if true; }
  }
}`;
      const ast = parseToAST(source)!;
      expect(projectCollectionGroupAst(ast, 'landmarks')).not.toBeNull();
    }
  });

  it('identifies unseeded lookup/claim dependencies, request.query reads, and optimistic field scalars', () => {
    const lookupAst = parseToAST(`rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /orgs/{orgId}/items/{id} {
      allow list: if exists(/databases/$(database)/documents/orgs/$(orgId)/members/$(request.auth.uid));
    }
  }
}`)!;
    const lookupInfo = inspectRetainedRules(lookupAst, 'orgs/o1/items/__listPlaceholder__', new Set());
    expect(lookupInfo.usesUnseededContext).toBe(true);
    expect(lookupInfo.usesRequestQuery).toBe(false);

    const queryAst = parseToAST(`rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /feed/{id} {
      allow list: if request.query.limit <= 25 && resource.data.status in ['open', 'pinned'];
    }
  }
}`)!;
    const queryInfo = inspectRetainedRules(queryAst, 'feed/__listPlaceholder__', new Set());
    expect(queryInfo.usesUnseededContext).toBe(false);
    expect(queryInfo.usesRequestQuery).toBe(true);
    expect(collectOptimisticFieldScalars(queryAst, 'feed/__listPlaceholder__', 'status')).toContain('open');
  });

  it('marks unseeded auth.uid value constraints and auth.token method calls as unseeded context', () => {
    const unseededConditions = [
      "request.auth != null && request.auth.uid == 'admin-1'",
      "request.auth != null && request.auth.uid in ['admin-1', 'admin-2']",
      "request.auth != null && request.auth.uid.matches('^staff_.*')",
      "request.auth != null && request.auth.token.get('role', '') == 'admin'",
      "request.auth != null && request.auth.token.keys().hasAny(['admin'])",
    ];
    for (const cond of unseededConditions) {
      const ast = parseToAST(`rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /items/{id} {
      allow list: if ${cond};
    }
  }
}`)!;
      expect(inspectRetainedRules(ast, 'items/__listPlaceholder__', new Set()).usesUnseededContext).toBe(true);
    }

    const dischargedAst = parseToAST(`rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /users/{userId}/items/{id} {
      allow list: if request.auth.uid != null && request.auth.uid == userId && resource.data.ownerId == request.auth.uid;
    }
  }
}`)!;
    expect(
      inspectRetainedRules(dischargedAst, 'users/u1/items/__listPlaceholder__', new Set()).usesUnseededContext,
    ).toBe(false);

    const helperWrappedUidAst = parseToAST(`rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    function currentUid() {
      return request.auth.uid;
    }
    function ownsDoc(docData) {
      let uid = currentUid();
      return docData.ownerId == uid;
    }
    match /items/{id} {
      allow list: if request.auth != null
        && ownsDoc(resource.data)
        && request.query.limit <= 10;
    }
  }
}`)!;
    const helperInfo = inspectRetainedRules(helperWrappedUidAst, 'items/__listPlaceholder__', new Set());
    expect(helperInfo.usesUnseededContext).toBe(false);
    expect(helperInfo.usesRequestQuery).toBe(true);
  });
});
