import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { provePolicy } from '@pyric/rules/experimental/policy';

const CLAIM_ITEM = `
use extension bounded;
use extension methods;

transition ClaimItem {
  require signedIn {
    return input.uid is string && input.uid.size() > 0;
  }
  require validItem {
    return input.itemId is string && input.itemId.size() > 0;
  }
  require uniquePerItem {
    return bounded.count(
      before.claims,
      c => c.itemId == input.itemId && c.uid == input.uid,
      64
    ) == 0;
  }
  require maxPerUser {
    return bounded.count(
      before.claims,
      c => c.uid == input.uid,
      64
    ) < 2;
  }
  require recordsClaim {
    return after.claims is list
      && before.claims is list
      && after.claims.size() == before.claims.size() + 1;
  }
}
`;

describe('@pyric/rules/experimental/policy', () => {
  test('provePolicy reaches ALLOW, denies every requirement cleanly, and reports clamping', () => {
    const opts = {
      fuzz: { seed: 1337, cases: 5000, includeAdversarial: true },
      scenarios: [
        {
          name: 'first claim succeeds',
          transition: {
            before: { claims: [] },
            after: { claims: [{ itemId: 'i1', uid: 'u1' }] },
            input: { uid: 'u1', itemId: 'i1' },
          },
          expectOk: true,
        },
      ],
    };
    const first = provePolicy(CLAIM_ITEM, opts);
    const second = provePolicy(CLAIM_ITEM, opts);
    assert.equal(first.ok, true);
    assert.equal(first.fuzz.casesRequested, 5000);
    assert.equal(first.fuzz.casesRun, 2000);
    assert.equal(first.fuzz.clamped, true);
    assert.ok((first.fuzz.coverage?.allowCount ?? 0) > 0);
    assert.deepEqual(first.fuzz.coverage?.deniedRequirements, [
      'signedIn',
      'validItem',
      'uniquePerItem',
      'maxPerUser',
      'recordsClaim',
    ]);
    assert.equal(JSON.stringify(first), JSON.stringify(second));
  });

  test('provePolicy enforces opt-in requireAllow gate while defaulting to false', () => {
    const denyAll = 'transition DenyAll { require blocked { return false; } }';
    assert.equal(provePolicy(denyAll, { fuzz: { seed: 7, cases: 16 } }).ok, true);
    const strict = provePolicy(denyAll, { fuzz: { seed: 7, cases: 16, requireAllow: true } });
    assert.equal(strict.ok, false);
    assert.ok(strict.fuzz.coverage?.warnings.some((w) => w.includes('requireAllow')));
  });

  test('provePolicy model checker finds shortest off-by-one counterexample and verifies fix', () => {
    const users = ['u1', 'u2'];
    const items = ['i1', 'i2', 'i3', 'i4'];
    const model = {
      initialStates: [{ claims: [] }],
      actions: () => users.flatMap((uid) => items.map((itemId) => ({ uid, itemId }))),
      apply: (state, action) => ({ claims: [...state.claims, { itemId: action.itemId, uid: action.uid }] }),
      toTransition: (state, action, nextState) => ({
        before: { claims: state.claims },
        after: { claims: nextState.claims },
        input: { uid: action.uid, itemId: action.itemId },
      }),
      stateKey: (state) => state.claims.map((c) => `${c.uid}:${c.itemId}`).sort().join('|'),
      invariants: [
        {
          name: 'maxPerUser',
          check: (state) => users.every((u) => state.claims.filter((c) => c.uid === u).length <= 2),
        },
      ],
    };

    const buggy = provePolicy(CLAIM_ITEM.replace(') < 2;', ') <= 2;'), { fuzz: { enabled: false }, model });
    assert.equal(buggy.ok, false);
    assert.equal(buggy.model?.ok, false);
    assert.equal(buggy.model?.counterexample?.kind, 'invariant');
    assert.equal(buggy.model?.counterexample?.moves.length, 2);
    assert.deepEqual(buggy.model?.counterexample?.attemptedAction, { uid: 'u1', itemId: 'i3' });
    assert.equal(buggy.model?.durationMs, undefined);

    const fixed = provePolicy(CLAIM_ITEM, { fuzz: { enabled: false }, model });
    assert.equal(fixed.ok, true);
    assert.equal(fixed.model?.ok, true);
    assert.equal(fixed.model?.exhaustive, true);
    assert.equal(fixed.model?.statesVisited, 121);
  });
});
