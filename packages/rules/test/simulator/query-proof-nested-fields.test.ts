import { describe, expect, test } from 'bun:test';
import { firestoreRules, reference } from '../../src/index.js';
import type { ListQueryWhereConstraint } from '../../src/test/spec.js';

type TestAuth = { uid: string; token?: Record<string, unknown> } | null;

function rulesFor(body: string): string {
  return `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /items/{id} {
      ${body}
    }
  }
}`;
}

function listDecision(
  rulesSource: string,
  where: ListQueryWhereConstraint[],
  auth: TestAuth = { uid: 'u1', token: { email: 'ada@example.test' } },
): 'ALLOW' | 'DENY' {
  const report = firestoreRules(rulesSource).simulate([
    {
      description: 'list items',
      expectation: 'ALLOW',
      method: 'list',
      path: 'items',
      auth,
      query: { where },
    },
  ]);
  const decision = report.cases[0]?.decision;
  if (decision !== 'ALLOW' && decision !== 'DENY') {
    throw new Error(`unexpected decision: ${String(decision)}`);
  }
  return decision;
}

describe('nested-field list query proofs', () => {
  const ownerEmailRules = rulesFor(
    'allow list: if request.auth != null && request.auth.token.email == resource.data.owner.email;',
  );

  test('proves nested equality against request.auth.token.email and rejects mismatches or missing auth', () => {
    expect(listDecision(ownerEmailRules, [{ field: 'owner.email', op: '==', value: 'ada@example.test' }])).toBe('ALLOW');
    expect(listDecision(ownerEmailRules, [{ field: 'owner.email', op: '==', value: 'bea@example.test' }])).toBe('DENY');
    expect(listDecision(ownerEmailRules, [])).toBe('DENY');
    expect(listDecision(ownerEmailRules, [{ field: 'owner.email', op: '==', value: 'ada@example.test' }], null)).toBe('DENY');
    expect(
      listDecision(ownerEmailRules, [{ field: 'owner.email', op: '==', value: 'ada@example.test' }], { uid: 'u1' }),
    ).toBe('DENY');
  });

  test('handles nested equality to null without allowing a missing or non-null token email', () => {
    const nullRule = rulesFor('allow list: if resource.data.owner.email == null;');
    expect(listDecision(nullRule, [{ field: 'owner.email', op: '==', value: null }])).toBe('ALLOW');
    expect(listDecision(nullRule, [{ field: 'owner.email', op: '==', value: 'ada@example.test' }])).toBe('DENY');
    expect(listDecision(nullRule, [])).toBe('DENY');
    expect(listDecision(ownerEmailRules, [{ field: 'owner.email', op: '==', value: null }])).toBe('DENY');
    expect(listDecision(ownerEmailRules, [{ field: 'owner.email', op: '==', value: null }], { uid: 'u1' })).toBe('DENY');
  });

  test('does not confuse literal-dot keys or backtick-escaped filters with nested map paths', () => {
    const literalDotRule = rulesFor(
      "allow list: if request.auth != null && resource.data['owner.email'] == request.auth.token.email;",
    );
    expect(listDecision(literalDotRule, [{ field: 'owner.email', op: '==', value: 'ada@example.test' }])).toBe('DENY');
    expect(listDecision(literalDotRule, [{ field: '`owner.email`', op: '==', value: 'ada@example.test' }])).toBe('DENY');
    expect(listDecision(ownerEmailRules, [{ field: '`owner.email`', op: '==', value: 'ada@example.test' }])).toBe('DENY');

    const splitBacktickRule = rulesFor("allow list: if resource.data['`owner']['email`'] == 'ada@example.test';");
    expect(listDecision(splitBacktickRule, [{ field: '`owner.email`', op: '==', value: 'ada@example.test' }])).toBe('DENY');

    const singleBacktickRule = rulesFor("allow list: if resource.data['a`b'] == 'v';");
    expect(listDecision(singleBacktickRule, [{ field: 'a`b', op: '==', value: 'v' }])).toBe('ALLOW');
    const singleBackslashRule = rulesFor("allow list: if resource.data['a\\\\b'] == 'v';");
    expect(listDecision(singleBackslashRule, [{ field: 'a\\b', op: '==', value: 'v' }])).toBe('ALLOW');
  });

  test('a query may pin the parent reference of a member used in an equality', () => {
    const refRule = rulesFor('allow list: if resource.data.ownerRef.id == request.auth.uid;');
    expect(
      listDecision(refRule, [{ field: 'ownerRef', op: '==', value: reference('users/u1') }], { uid: 'u1' }),
    ).toBe('ALLOW');
    expect(
      listDecision(refRule, [{ field: 'ownerRef', op: '==', value: reference('users/u2') }], { uid: 'u1' }),
    ).toBe('DENY');
  });

  test('proves nested finite in and rejects mixed, null-containing, and inequality filters', () => {
    const allowedSetRule = rulesFor("allow list: if resource.data.owner.role in ['editor', 'viewer'];");
    expect(listDecision(allowedSetRule, [{ field: 'owner.role', op: 'in', value: ['editor', 'viewer'] }])).toBe('ALLOW');
    expect(listDecision(allowedSetRule, [{ field: 'owner.role', op: 'in', value: ['editor', 'guest'] }])).toBe('DENY');
    expect(listDecision(allowedSetRule, [{ field: 'owner.role', op: 'in', value: ['editor', null] }])).toBe('DENY');
    expect(listDecision(ownerEmailRules, [{ field: 'owner.email', op: 'in', value: ['ada@example.test'] }])).toBe('ALLOW');
    expect(
      listDecision(ownerEmailRules, [{ field: 'owner.email', op: 'in', value: ['ada@example.test', 'bea@example.test'] }]),
    ).toBe('DENY');

    const notBlockedRule = rulesFor("allow list: if resource.data.owner.role != 'blocked';");
    expect(listDecision(notBlockedRule, [{ field: 'owner.role', op: '!=', value: 'blocked' }])).toBe('DENY');
    expect(listDecision(notBlockedRule, [{ field: 'owner.role', op: 'not-in', value: ['blocked'] }])).toBe('DENY');
    expect(listDecision(notBlockedRule, [{ field: 'owner.role', op: '==', value: 'viewer' }])).toBe('ALLOW');

    const rangeRule = rulesFor('allow list: if resource.data.owner.tier < 5;');
    expect(listDecision(rangeRule, [{ field: 'owner.tier', op: '<', value: 5 }])).toBe('DENY');
  });

  test('proves nested array-contains and array-contains-any only when every alternative matches', () => {
    const memberRule = rulesFor("allow list: if 'staff' in resource.data.owner.groups;");
    expect(listDecision(memberRule, [{ field: 'owner.groups', op: 'array-contains', value: 'staff' }])).toBe('ALLOW');
    expect(listDecision(memberRule, [{ field: 'owner.groups', op: 'array-contains', value: 'guest' }])).toBe('DENY');
    expect(listDecision(memberRule, [{ field: 'owner.groups', op: 'array-contains-any', value: ['staff'] }])).toBe('ALLOW');
    expect(
      listDecision(memberRule, [{ field: 'owner.groups', op: 'array-contains-any', value: ['staff', 'guest'] }]),
    ).toBe('DENY');

    const hasAnyRule = rulesFor("allow list: if resource.data.owner.groups.hasAny(['staff', 'admin']);");
    expect(listDecision(hasAnyRule, [{ field: 'owner.groups', op: 'array-contains', value: 'staff' }])).toBe('ALLOW');
    const hasAllRule = rulesFor("allow list: if resource.data.owner.groups.hasAll(['staff', 'admin']);");
    expect(listDecision(hasAllRule, [{ field: 'owner.groups', op: 'array-contains', value: 'staff' }])).toBe('DENY');
  });

  test('preserves numeric int/float expansion and resolves nested paths through helpers', () => {
    const intRule = rulesFor('allow list: if resource.data.owner.tier is int;');
    expect(listDecision(intRule, [{ field: 'owner.tier', op: '==', value: 1 }])).toBe('DENY');

    const helperRule = rulesFor(`
      function owner() { return resource.data.owner; }
      allow list: if request.auth != null && owner().contact.email == request.auth.token.email;
    `);
    expect(
      listDecision(helperRule, [{ field: 'owner.contact.email', op: '==', value: 'ada@example.test' }]),
    ).toBe('ALLOW');
  });
});
