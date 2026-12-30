import { describe, expect, test } from 'bun:test';
import { parseToAST } from '../../src/grammar/FirestoreParser.js';
import {
  collectMatches,
  getFunctionScope,
  indexRulesetScopes,
  renderMatchBlockPath,
} from '../../src/simulator/match-resolution.js';
import { collectRootMatches } from '../../src/simulator/root-match.js';
import { SimulateFirestoreRulesHandler } from '../../src/simulator/handler.js';
import type { PathResolutionEntry } from '../../src/test/spec.js';

function parse(children: string) {
  return parseToAST(`rules_version = '2';
    function globalHelper() { return true; }
    service cloud.firestore {
      function serviceHelper() { return globalHelper(); }
      match /databases/{database}/documents {
        function rootHelper() { return serviceHelper(); }
        ${children}
      }
    }`)!;
}

function resolve(children: string, path: string) {
  const ast = parse(children);
  const functions = [
    ...(ast.functions ?? []),
    ...(ast.service.functions ?? []),
    ...ast.service.match.functions,
  ];
  return ast.service.match.children.flatMap((block) =>
    collectMatches(block, path.split('/'), functions, ast.version));
}

describe('collectMatches', () => {
  test('returns every overlapping match with independent bindings', () => {
    const matches = resolve(`
      match /items/{itemId} { allow read: if true; }
      match /{collection}/{docId} { allow read: if true; }
    `, 'items/a');

    expect(matches.map((match) => match.pathVariables)).toEqual([
      { itemId: 'a' },
      { collection: 'items', docId: 'a' },
    ]);
  });

  test('merges nested bindings and marks only the candidate document wildcard', () => {
    const [match] = resolve(`match /users/{userId} {
      function ancestorHelper() { return rootHelper(); }
      match /items/{itemId} {
        function itemHelper() { return ancestorHelper(); }
        allow read: if itemHelper();
      }
    }`, 'users/alice/items/a');

    expect(match?.pathVariables).toEqual({ userId: 'alice', itemId: 'a' });
    expect(match?.candidateVariables).toEqual(['itemId']);
    expect(match?.functions.map((fn) => fn.name)).toEqual([
      'globalHelper',
      'serviceHelper',
      'rootHelper',
      'ancestorHelper',
      'itemHelper',
    ]);
  });

  test('marks a recursive wildcard as candidate-dependent', () => {
    const [match] = resolve(`match /{document=**} {
      allow read: if true;
    }`, 'parents/a/items/b');

    expect(match?.pathVariables).toEqual({ document: 'parents/a/items/b' });
    expect(match?.candidateVariables).toEqual(['document']);
    expect(match && renderMatchBlockPath(match.block)).toBe('/{document=**}');
  });

  test('a recursive wildcard followed by segments matches zero or more leading segments', () => {
    const rule = 'match /{path=**}/items/{id} { allow read: if true; }';

    expect(resolve(rule, 'items/a').map((match) => match.pathVariables)).toEqual([{ path: '', id: 'a' }]);
    expect(resolve(rule, 'users/u1/items/a').map((match) => match.pathVariables))
      .toEqual([{ path: 'users/u1', id: 'a' }]);
    expect(resolve(rule, 'items/items/items/a').map((match) => match.pathVariables))
      .toEqual([{ path: 'items/items', id: 'a' }]);
    expect(resolve(rule, 'users/u1/items/a').map((match) => match.candidateVariables)).toEqual([['id']]);
    expect(resolve(rule, 'users/u1/other/a')).toEqual([]);
    expect(resolve(rule, 'users/u1/items/a/sub/b')).toEqual([]);
    expect(resolve(rule, 'users/u1')).toEqual([]);
  });

  test('a block whose recursive wildcard is followed by segments resolves nested matches at root and depth', () => {
    const rule = `match /{group=**}/groups/{groupId} {
      match /members/{memberId} { allow get: if true; }
    }`;

    const rootMatches = resolve(rule, 'groups/g1/members/m1');
    expect(rootMatches.map((match) => match.pathVariables)).toEqual([
      { group: '', groupId: 'g1', memberId: 'm1' },
    ]);
    expect(rootMatches[0]?.recursiveVariables).toEqual(['group']);
    expect(rootMatches[0]?.candidateVariables).toEqual(['memberId']);

    const nestedMatches = resolve(rule, 'orgs/o1/groups/g1/members/m1');
    expect(nestedMatches.map((match) => match.pathVariables)).toEqual([
      { group: 'orgs/o1', groupId: 'g1', memberId: 'm1' },
    ]);
    expect(nestedMatches[0]?.recursiveVariables).toEqual(['group']);
    expect(nestedMatches[0]?.candidateVariables).toEqual(['memberId']);

    // Outer document without the nested segment matches only the outer block (no child).
    const groupDocMatches = resolve(rule, 'orgs/o1/groups/g1');
    expect(groupDocMatches.map((match) => renderMatchBlockPath(match.block))).toEqual([
      '/{group=**}/groups/{groupId}',
    ]);
    expect(groupDocMatches[0]?.pathVariables).toEqual({ group: 'orgs/o1', groupId: 'g1' });
    expect(groupDocMatches[0]?.candidateVariables).toEqual(['groupId']);

    // Repeated parent segment binds the longest prefix whose trailing segments fit the child.
    expect(resolve(rule, 'groups/g1/groups/g2/members/m1').map((match) => match.pathVariables)).toEqual([
      { group: 'groups/g1', groupId: 'g2', memberId: 'm1' },
    ]);

    // Sibling collection under groups matches no child and records no-matching-child on parent.
    const ast = parse(rule);
    const attempts: PathResolutionEntry[] = [];
    expect(collectMatches(
      ast.service.match.children[0]!,
      ['orgs', 'o1', 'groups', 'g1', 'other', 'x1'],
      [],
      ast.version,
      { push: (entry) => attempts.push(entry) },
    )).toEqual([]);
    expect(attempts).toEqual(expect.arrayContaining([
      expect.objectContaining({ blockPath: '/members/{memberId}', reason: 'literal-mismatch' }),
      expect.objectContaining({ blockPath: '/{group=**}/groups/{groupId}', reason: 'no-matching-child' }),
    ]));
  });

  test('resolves multi-level nested matches, prefixed non-final globs, and parent helper scopes', () => {
    const rule = `match /orgs/{orgId}/{sub=**}/groups/{groupId} {
      function inTargetGroup() { return orgId == 'o1' && groupId == 'g1'; }
      match /members/{memberId} {
        match /roles/{roleId} {
          allow get: if inTargetGroup() && memberId == 'm1' && roleId == 'r1';
        }
      }
    }`;

    const rootSub = resolve(rule, 'orgs/o1/groups/g1/members/m1/roles/r1');
    expect(rootSub.map((match) => match.pathVariables)).toEqual([
      { orgId: 'o1', sub: '', groupId: 'g1', memberId: 'm1', roleId: 'r1' },
    ]);
    expect(rootSub[0]?.recursiveVariables).toEqual(['sub']);
    expect(rootSub[0]?.candidateVariables).toEqual(['roleId']);

    const deepSub = resolve(rule, 'orgs/o1/teams/t1/groups/g1/members/m1/roles/r1');
    expect(deepSub.map((match) => match.pathVariables)).toEqual([
      { orgId: 'o1', sub: 'teams/t1', groupId: 'g1', memberId: 'm1', roleId: 'r1' },
    ]);

    const handler = new SimulateFirestoreRulesHandler();
    const sim = handler.simulate(`rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    ${rule}
  }
}`, [
      {
        description: 'parent helper sees split groupId at root sub',
        expectation: 'ALLOW',
        method: 'get',
        path: 'orgs/o1/groups/g1/members/m1/roles/r1',
        resource: { active: true },
      },
      {
        description: 'parent helper sees split groupId at deep sub',
        expectation: 'ALLOW',
        method: 'get',
        path: 'orgs/o1/teams/t1/groups/g1/members/m1/roles/r1',
        resource: { active: true },
      },
      {
        description: 'parent helper denies mismatched groupId',
        expectation: 'DENY',
        method: 'get',
        path: 'orgs/o1/teams/t1/groups/g2/members/m1/roles/r1',
        resource: { active: true },
      },
    ]);
    expect(sim.success).toBe(true);
    if (sim.success) {
      expect(sim.data.results.map((r) => r.decision)).toEqual(['ALLOW', 'ALLOW', 'DENY']);
    }
  });

  test('resolves nested matches and repeated segments under a root block with a non-final recursive wildcard', () => {
    const ast = parseToAST(`rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents/{group=**}/groups/{groupId} {
    allow get: if groupId == 'g2';
    match /members/{memberId} {
      allow get: if groupId == 'g2' && memberId == 'm1';
    }
  }
}`)!;

    const ownMatches = collectRootMatches(ast, 'groups/g1/groups/g2', []);
    expect(ownMatches.map((m) => m.pathVariables)).toEqual([
      { database: '(default)', group: 'groups/g1', groupId: 'g2' },
    ]);
    expect(ownMatches[0]?.candidateVariables).toEqual(['groupId']);

    const childMatches = collectRootMatches(ast, 'groups/g1/groups/g2/members/m1', []);
    expect(childMatches.map((m) => m.pathVariables)).toEqual([
      { database: '(default)', group: 'groups/g1', groupId: 'g2', memberId: 'm1' },
    ]);
    expect(childMatches[0]?.candidateVariables).toEqual(['memberId']);

    const rootChildMatches = collectRootMatches(ast, 'groups/g2/members/m1', []);
    expect(rootChildMatches.map((m) => m.pathVariables)).toEqual([
      { database: '(default)', group: '', groupId: 'g2', memberId: 'm1' },
    ]);
  });

  test('enforces list rules and static query proof on nested matches under a non-final recursive wildcard', () => {
    const handler = new SimulateFirestoreRulesHandler();
    const rules = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{group=**}/groups/{groupId} {
      match /members/{memberId} {
        allow list: if resource.data.group == groupId;
      }
    }
  }
}`;
    const sim = handler.simulate(rules, [
      {
        description: 'list members with matching group equality filter ALLOW',
        expectation: 'ALLOW',
        method: 'list',
        path: 'orgs/o1/groups/g1/members',
        query: { where: [{ field: 'group', op: '==', value: 'g1' }] },
      },
      {
        description: 'list members without matching filter DENY',
        expectation: 'DENY',
        method: 'list',
        path: 'orgs/o1/groups/g1/members',
      },
    ]);
    expect(sim.success).toBe(true);
    if (sim.success) {
      expect(sim.data.results.map((r) => r.decision)).toEqual(['ALLOW', 'DENY']);
    }
  });

  test('a final recursive wildcard lets a nested match continue at any depth, binding the longest prefix', () => {
    const rule = `match /{document=**} {
      allow read: if true;
      match /notes/{noteId} { allow get: if true; }
    }`;

    expect(resolve(rule, 'notes/n1').map((match) => match.pathVariables)).toEqual([
      { document: 'notes/n1' },
      { document: '', noteId: 'n1' },
    ]);
    expect(resolve(rule, 'notes/n1/notes/n2').map((match) => match.pathVariables)).toEqual([
      { document: 'notes/n1/notes/n2' },
      { document: 'notes/n1', noteId: 'n2' },
    ]);
    expect(resolve(rule, 'a/1/notes/n1')[1]?.candidateVariables).toEqual(['noteId']);
  });

  test('a nested recursive wildcard matches zero segments after a block that consumed the path', () => {
    const rule = `match /p/{gid} {
      match /{rest=**} { allow read: if true; }
    }`;
    expect(resolve(rule, 'p/d1').map((match) => [renderMatchBlockPath(match.block), match.pathVariables])).toEqual([
      ['/p/{gid}', { gid: 'd1' }],
      ['/{rest=**}', { gid: 'd1', rest: '' }],
    ]);
    expect(resolve(rule, 'p/d1/q/e1').map((match) => match.pathVariables)).toEqual([
      { gid: 'd1', rest: 'q/e1' },
    ]);
  });

  test('records literal near misses and unmatched child containers', () => {
    const ast = parse(`match /users/{userId} {
      match /items/{itemId} { allow read: if true; }
    }`);
    const attempts: PathResolutionEntry[] = [];
    const recorder = { push: (entry: PathResolutionEntry) => attempts.push(entry) };

    expect(collectMatches(
      ast.service.match.children[0]!,
      ['users', 'alice', 'other', 'a'],
      [],
      ast.version,
      recorder,
    )).toEqual([]);
    expect(attempts).toEqual(expect.arrayContaining([
      expect.objectContaining({ blockPath: '/items/{itemId}', reason: 'literal-mismatch' }),
      expect.objectContaining({ blockPath: '/users/{userId}', reason: 'no-matching-child' }),
    ]));
  });

  test('indexes lexical declaration scopes per function (FS-SIM-1, FS-COV-1)', () => {
    const ast = parse(`match /users/{userId} {
      function userHelper() { return userId == 'alice'; }
      match /items/{itemId} {
        function itemHelper() { return userHelper(); }
        allow read: if itemHelper();
      }
    }`);
    indexRulesetScopes(ast);
    const globalFn = ast.functions![0]!;
    const userBlock = ast.service.match.children[0]!;
    const userFn = userBlock.functions[0]!;
    const itemFn = userBlock.children[0]!.functions[0]!;

    expect(getFunctionScope(globalFn)?.captures.has('database')).toBe(false);
    expect(getFunctionScope(userFn)?.captures.has('userId')).toBe(true);
    expect(getFunctionScope(userFn)?.captures.has('itemId')).toBe(false);
    expect(getFunctionScope(userFn)?.functions.has('itemHelper')).toBe(false);
    expect(getFunctionScope(itemFn)?.captures.has('itemId')).toBe(true);
    expect(getFunctionScope(itemFn)?.functions.has('userHelper')).toBe(true);
  });
});
