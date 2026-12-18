import { describe, expect, spyOn, test } from 'bun:test';
import {
  provePolicy,
  type PolicyModelCheckReport,
  type PolicyModelCounterexample,
  type ProvePolicyDeriveInvariant,
  type ProvePolicyModelInvariant,
  type ProvePolicyModelOptions,
  type ProvePolicyModelOracleVerdict,
} from '../../src/policy/index.js';
import { runModelCheck } from '../../src/policy/model-check.js';

interface Claim {
  itemId: string;
  uid: string;
}

interface ClaimState {
  claims: Claim[];
}

type ClaimAction =
  | { kind: 'claim'; uid: string; itemId: string }
  | { kind: 'release'; uid: string; itemId: string };

function claimPolicy(op: '<' | '<=', cap = 2): string {
  return `
use extension bounded;
use extension methods;

transition ClaimItem {
  require signedIn {
    return input.uid is string && input.uid.size() > 0;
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
    ) ${op} ${cap};
  }
  require recordsClaim {
    return after.claims is list
      && before.claims is list
      && after.claims.size() == before.claims.size() + 1;
  }
}
`;
}

function makeClaimModel(opts?: {
  users?: readonly string[];
  items?: readonly string[];
  cap?: number;
  allowRelease?: boolean;
  initialStates?: readonly ClaimState[];
  oracle?: ProvePolicyModelOptions<ClaimState, ClaimAction>['oracle'];
  requireLiveness?: false | 'any' | 'each';
  requireExhaustive?: boolean;
  paritySample?: number;
  includeDurationMs?: boolean;
  limits?: ProvePolicyModelOptions<ClaimState, ClaimAction>['limits'];
}): ProvePolicyModelOptions<ClaimState, ClaimAction> {
  const users = opts?.users ?? ['u1', 'u2'];
  const items = opts?.items ?? ['i1', 'i2', 'i3', 'i4'];
  const cap = opts?.cap ?? 2;
  const maxPerUser: ProvePolicyModelInvariant<ClaimState> = {
    name: 'maxPerUser',
    check(state) {
      for (const u of users) {
        const count = state.claims.filter((c) => c.uid === u).length;
        if (count > cap) return `user ${u} holds ${count} claims (max ${cap})`;
      }
      return true;
    },
  };
  return {
    initialStates: opts?.initialStates ?? [{ claims: [] }],
    actions(state) {
      const out: ClaimAction[] = [];
      for (const uid of users) {
        for (const itemId of items) out.push({ kind: 'claim', uid, itemId });
      }
      if (opts?.allowRelease) {
        for (const c of state.claims) out.push({ kind: 'release', uid: c.uid, itemId: c.itemId });
      }
      return out;
    },
    isGated: (action) => action.kind === 'claim',
    apply(state, action) {
      if (action.kind === 'release') {
        return { claims: state.claims.filter((c) => !(c.uid === action.uid && c.itemId === action.itemId)) };
      }
      return { claims: [...state.claims, { itemId: action.itemId, uid: action.uid }] };
    },
    toTransition(state, action, nextState) {
      return {
        before: { claims: state.claims },
        after: { claims: nextState.claims },
        input: { uid: action.uid, itemId: action.itemId },
      };
    },
    stateKey(state) {
      return state.claims
        .map((c) => `${c.uid}:${c.itemId}`)
        .sort()
        .join('|');
    },
    labelAction: (action) => `${action.kind}:${action.uid}:${action.itemId}`,
    invariants: [maxPerUser],
    oracle: opts?.oracle,
    requireLiveness: opts?.requireLiveness,
    requireExhaustive: opts?.requireExhaustive,
    paritySample: opts?.paritySample,
    includeDurationMs: opts?.includeDurationMs,
    limits: opts?.limits,
  };
}

describe('provePolicy bounded-exhaustive model checking (#3696)', () => {
  test('catches off-by-one <= 2 with shortest 3-move BFS counterexample and passes < 2 exhaustively', () => {
    const buggy = provePolicy(claimPolicy('<=', 2), {
      fuzz: { enabled: false },
      model: makeClaimModel(),
    });
    expect(buggy.ok).toBe(false);
    const model: PolicyModelCheckReport | undefined = buggy.model;
    expect(model).toBeDefined();
    expect(model!.ok).toBe(false);
    expect(model!.exhaustive).toBe(false);
    expect(model!.durationMs).toBeUndefined();
    const cx: PolicyModelCounterexample | undefined = model!.counterexample;
    expect(cx?.kind).toBe('invariant');
    expect(cx?.name).toBe('maxPerUser');
    expect(cx?.initialIndex).toBe(0);
    expect(cx?.moves).toHaveLength(2);
    expect(cx?.attemptedAction).toBe('claim:u1:i3');
    expect(cx?.verdict).toEqual({ ok: true });
    expect(JSON.parse(JSON.stringify(buggy)).model.counterexample.moves).toHaveLength(2);

    const fixed = provePolicy(claimPolicy('<', 2), {
      fuzz: { enabled: false },
      model: makeClaimModel(),
    });
    expect(fixed.ok).toBe(true);
    expect(fixed.model!.ok).toBe(true);
    expect(fixed.model!.exhaustive).toBe(true);
    expect(fixed.model!.truncated).toBeUndefined();
    expect(fixed.model!.counterexample).toBeUndefined();
    // Each of 2 users can hold 0, 1, or 2 of 4 items: (1 + 4 + 6)^2 = 121 states.
    expect(fixed.model!.statesVisited).toBe(121);
    expect(fixed.model!.allowedTransitions).toBeGreaterThan(0);
    expect(fixed.model!.deniedTransitions).toBeGreaterThan(0);
  });

  test('infers TState and TAction strictly without casts and omits report.model when unused', () => {
    const noModel = provePolicy('transition T { require ok { return true; } }', {
      fuzz: { enabled: false },
    });
    expect(noModel.ok).toBe(true);
    expect(noModel.model).toBeUndefined();
    expect('model' in noModel).toBe(false);

    const inferred = provePolicy('transition Step { require inc { return after.n == before.n + 1 && before.n < 3; } }', {
      fuzz: { enabled: false },
      model: {
        initialStates: [{ n: 0 }],
        actions: (s) => (s.n < 4 ? [{ delta: 1 }] : []),
        apply: (s, a) => ({ n: s.n + a.delta }),
        toTransition: (s, a, next) => ({ before: { n: s.n }, after: { n: next.n }, input: { delta: a.delta } }),
        stateKey: (s) => String(s.n),
        invariants: [{ name: 'bounded', check: (s) => s.n <= 3 }],
      },
    });
    expect(inferred.ok).toBe(true);
    expect(inferred.model!.exhaustive).toBe(true);
    expect(inferred.model!.statesVisited).toBe(4);
  });

  test('explores ungated release/reclaim edges and checks invariants on initial and ungated states', () => {
    const withRelease = provePolicy(claimPolicy('<', 2), {
      fuzz: { enabled: false },
      model: makeClaimModel({ users: ['u1'], items: ['i1', 'i2', 'i3'], allowRelease: true }),
    });
    expect(withRelease.ok).toBe(true);
    expect(withRelease.model!.exhaustive).toBe(true);
    expect(withRelease.model!.ungatedTransitions).toBeGreaterThan(0);

    // Ungated edge violating an invariant is still caught with shortest trace.
    const badUngated = provePolicy('transition T { require ok { return after.n == before.n + 1; } }', {
      fuzz: { enabled: false },
      model: {
        initialStates: [{ n: 0 }],
        actions: () => ['drop' as const, 'inc' as const],
        isGated: (a) => a === 'inc',
        apply: (s, a) => ({ n: a === 'drop' ? s.n - 1 : s.n + 1 }),
        toTransition: (s, _a, next) => ({ before: s, after: next, input: {} }),
        stateKey: (s) => String(s.n),
        invariants: [{ name: 'nonNegative', check: (s) => s.n >= 0 || `negative: ${s.n}` }],
      },
    });
    expect(badUngated.ok).toBe(false);
    expect(badUngated.model!.counterexample?.kind).toBe('invariant');
    expect(badUngated.model!.counterexample?.moves).toEqual([]);
    expect(badUngated.model!.counterexample?.attemptedAction).toBe('drop');
    expect(badUngated.model!.counterexample?.message).toBe('negative: -1');

    // Initial-state invariant violation stops immediately with empty moves.
    const badInit = provePolicy(claimPolicy('<', 1), {
      fuzz: { enabled: false },
      model: makeClaimModel({
        cap: 1,
        initialStates: [{ claims: [] }, { claims: [{ uid: 'u1', itemId: 'i1' }, { uid: 'u1', itemId: 'i2' }] }],
      }),
    });
    expect(badInit.ok).toBe(false);
    expect(badInit.model!.counterexample?.kind).toBe('invariant');
    expect(badInit.model!.counterexample?.initialIndex).toBe(1);
    expect(badInit.model!.counterexample?.moves).toEqual([]);
    expect(badInit.model!.counterexample?.attemptedAction).toBeUndefined();
  });

  test('oracle catches too-loose, too-strict (with trace), requirement mismatch, and skips undefined', () => {
    const refOracle = (state: ClaimState, action: ClaimAction): ProvePolicyModelOracleVerdict | undefined => {
      if (action.kind !== 'claim') return undefined;
      if (action.itemId === 'i4') return undefined; // exercise skip
      if (state.claims.some((c) => c.uid === action.uid && c.itemId === action.itemId)) {
        return { allowed: false, requirement: 'uniquePerItem', reason: 'duplicate claim' };
      }
      if (state.claims.filter((c) => c.uid === action.uid).length >= 2) {
        return { allowed: false, requirement: 'maxPerUser', reason: 'cap is 2' };
      }
      return { allowed: true };
    };

    // Too loose: policy allows 3rd claim (<= 2) while oracle denies at 2.
    const loose = provePolicy(claimPolicy('<=', 2), {
      fuzz: { enabled: false },
      model: makeClaimModel({ users: ['u1'], items: ['i1', 'i2', 'i3', 'i4'], oracle: refOracle }),
    });
    expect(loose.ok).toBe(false);
    expect(loose.model!.counterexample?.kind).toBe('oracle');
    expect(loose.model!.counterexample?.expected).toEqual({
      allowed: false,
      requirement: 'maxPerUser',
      reason: 'cap is 2',
    });

    // Too strict: policy allows only 1 claim (< 1) while oracle allows 2; trace is attached.
    const strict = provePolicy(claimPolicy('<', 1), {
      fuzz: { enabled: false },
      model: makeClaimModel({ users: ['u1'], items: ['i1', 'i2', 'i3'], oracle: refOracle }),
    });
    expect(strict.ok).toBe(false);
    expect(strict.model!.counterexample?.kind).toBe('oracle');
    expect(strict.model!.counterexample?.trace?.requirement).toBe('maxPerUser');
    expect(strict.model!.counterexample?.trace?.outcome).toBe('false');

    // Wrong requirement name on denied verdict.
    const wrongReq = provePolicy(claimPolicy('<', 2), {
      fuzz: { enabled: false },
      model: makeClaimModel({
        users: ['u1'],
        items: ['i1', 'i2'],
        oracle: (state, action) =>
          state.claims.some((c) => c.itemId === action.itemId)
            ? { allowed: false, requirement: 'maxPerUser' }
            : undefined,
      }),
    });
    expect(wrongReq.ok).toBe(false);
    expect(wrongReq.model!.counterexample?.kind).toBe('oracle');
    expect(wrongReq.model!.counterexample?.message).toContain('expected requirement=maxPerUser');
    expect(wrongReq.model!.counterexample?.trace?.requirement).toBe('uniquePerItem');
  });

  test('supports multiple initialStates for boundary probes beyond canonical item count', () => {
    const probeClaims: Claim[] = Array.from({ length: 10 }, (_, i) => ({ uid: 'u1', itemId: `p${i}` }));
    const report = provePolicy(claimPolicy('<=', 10), {
      fuzz: { enabled: false },
      model: makeClaimModel({
        users: ['u1'],
        items: ['i1', 'i2'],
        cap: 10,
        initialStates: [{ claims: [] }, { claims: probeClaims }],
      }),
    });
    expect(report.ok).toBe(false);
    expect(report.model!.counterexample?.kind).toBe('invariant');
    expect(report.model!.counterexample?.initialIndex).toBe(1);
    expect(report.model!.counterexample?.moves).toEqual([]);
    expect(report.model!.counterexample?.attemptedAction).toBe('claim:u1:i1');
  });

  test('checks deriveInvariants on derive transitions and fails closed when hasDerive is false', () => {
    const derivePolicy = `
      use extension derive;
      transition Advance {
        derive {
          return { 'next': before.step + input.delta };
        }
        require matchesNext {
          return after.step == derived.next && before.step < 2;
        }
      }
    `;
    const checkNext: ProvePolicyDeriveInvariant<{ step: number }, number> = {
      name: 'nextIsPositiveAndSmall',
      check: (derived) => {
        const next = (derived as { next: number }).next;
        return next <= 2 || `derived.next=${next} exceeded 2`;
      },
    };
    const badDerive = provePolicy(derivePolicy, {
      fuzz: { enabled: false },
      model: {
        initialStates: [{ step: 0 }],
        actions: () => [1],
        apply: (s, d) => ({ step: s.step + d }),
        toTransition: (s, d, next) => ({ before: s, after: next, input: { delta: d } }),
        stateKey: (s) => String(s.step),
        invariants: [],
        deriveInvariants: [checkNext],
      },
    });
    expect(badDerive.ok).toBe(false);
    expect(badDerive.model!.counterexample?.kind).toBe('derive');
    expect(badDerive.model!.counterexample?.name).toBe('nextIsPositiveAndSmall');
    expect(badDerive.model!.counterexample?.derived).toEqual({ next: 3 });

    const goodDerive = provePolicy(derivePolicy, {
      fuzz: { enabled: false },
      model: {
        initialStates: [{ step: 0 }],
        actions: () => [1],
        apply: (s, d) => ({ step: s.step + d }),
        toTransition: (s, d, next) => ({ before: s, after: next, input: { delta: d } }),
        stateKey: (s) => String(s.step),
        invariants: [],
        deriveInvariants: [{ name: 'exactSum', check: (d, _t, s, a) => (d as { next: number }).next === s.step + a }],
        paritySample: 8,
      },
    });
    expect(goodDerive.ok).toBe(true);
    expect(goodDerive.model!.ok).toBe(true);
    expect(goodDerive.model!.paritySampled).toBeGreaterThan(0);

    // Policy without derive block fails closed with config-error.
    const noDerive = provePolicy('transition Plain { require ok { return true; } }', {
      fuzz: { enabled: false },
      model: {
        initialStates: [{ step: 0 }],
        actions: () => [1],
        apply: (s) => s,
        toTransition: (s) => ({ before: s, after: s, input: {} }),
        stateKey: (s) => String(s.step),
        invariants: [],
        deriveInvariants: [{ name: 'unused', check: () => true }],
      },
    });
    expect(noDerive.ok).toBe(false);
    expect(noDerive.model!.ok).toBe(false);
    expect(noDerive.model!.counterexample?.kind).toBe('config-error');
    expect(noDerive.model!.counterexample?.name).toBe('missing-derive');
  });

  test('supports requireLiveness false, any, and each (including mixed-terminal and shared states)', () => {
    const denyAll = 'transition Deny { require no { return false; } }';
    const baseModel = (requireLiveness: false | 'any' | 'each') => ({
      initialStates: [{ n: 0 }],
      actions: () => [1],
      apply: (s: { n: number }) => ({ n: s.n + 1 }),
      toTransition: (s: { n: number }, _a: number, next: { n: number }) => ({ before: s, after: next, input: {} }),
      stateKey: (s: { n: number }) => String(s.n),
      invariants: [],
      requireLiveness,
    });
    expect(provePolicy(denyAll, { fuzz: { enabled: false }, model: baseModel(false) }).ok).toBe(true);
    const anyFail = provePolicy(denyAll, { fuzz: { enabled: false }, model: baseModel('any') });
    expect(anyFail.ok).toBe(false);
    expect(anyFail.model!.counterexample?.kind).toBe('liveness');

    // Mixed initial states: state 0 is empty (live), state 1 is already full (terminal, no release).
    const full: ClaimState = { claims: [{ uid: 'u1', itemId: 'i1' }, { uid: 'u1', itemId: 'i2' }] };
    const mixedAny = provePolicy(claimPolicy('<', 2), {
      fuzz: { enabled: false },
      model: makeClaimModel({ users: ['u1'], items: ['i1', 'i2', 'i3'], initialStates: [{ claims: [] }, full], requireLiveness: 'any' }),
    });
    expect(mixedAny.ok).toBe(true);

    const mixedEach = provePolicy(claimPolicy('<', 2), {
      fuzz: { enabled: false },
      model: makeClaimModel({ users: ['u1'], items: ['i1', 'i2', 'i3'], initialStates: [{ claims: [] }, full], requireLiveness: 'each' }),
    });
    expect(mixedEach.ok).toBe(false);
    expect(mixedEach.model!.counterexample?.kind).toBe('liveness');
    expect(mixedEach.model!.counterexample?.initialIndex).toBe(1);

    // With ungated release enabled, the full initial state can reach an already-visited live state.
    const mixedEachRelease = provePolicy(claimPolicy('<', 2), {
      fuzz: { enabled: false },
      model: makeClaimModel({
        users: ['u1'], items: ['i1', 'i2', 'i3'], allowRelease: true,
        initialStates: [{ claims: [] }, full], requireLiveness: 'each',
      }),
    });
    expect(mixedEachRelease.ok).toBe(true);
  });

  test('reports truncation at maxStates, maxDepth, and maxDurationMs with requireExhaustive', () => {
    const capStatesSoft = provePolicy(claimPolicy('<', 2), {
      fuzz: { enabled: false },
      model: makeClaimModel({ limits: { maxStates: 5 } }),
    });
    expect(capStatesSoft.ok).toBe(true);
    expect(capStatesSoft.model!.exhaustive).toBe(false);
    expect(capStatesSoft.model!.truncated).toBe('maxStates');
    expect(capStatesSoft.model!.statesVisited).toBe(5);

    const capStatesStrict = provePolicy(claimPolicy('<', 2), {
      fuzz: { enabled: false },
      model: makeClaimModel({ limits: { maxStates: 5 }, requireExhaustive: true }),
    });
    expect(capStatesStrict.ok).toBe(false);
    expect(capStatesStrict.model!.ok).toBe(false);
    expect(capStatesStrict.model!.truncated).toBe('maxStates');

    const capDepth = provePolicy(claimPolicy('<=', 2), {
      fuzz: { enabled: false },
      model: makeClaimModel({ limits: { maxDepth: 2 } }),
    });
    expect(capDepth.ok).toBe(true);
    expect(capDepth.model!.exhaustive).toBe(false);
    expect(capDepth.model!.truncated).toBe('maxDepth');
    expect(capDepth.model!.maxDepthReached).toBe(2);

    const capDepthStrict = provePolicy(claimPolicy('<=', 2), {
      fuzz: { enabled: false },
      model: makeClaimModel({ limits: { maxDepth: 2 }, requireExhaustive: true }),
    });
    expect(capDepthStrict.ok).toBe(false);

    let now = 5_000_000;
    const spy = spyOn(Date, 'now').mockImplementation(() => {
      const cur = now;
      now += 25;
      return cur;
    });
    try {
      const timed = provePolicy(claimPolicy('<', 2), {
        fuzz: { enabled: false },
        model: makeClaimModel({ limits: { maxDurationMs: 50 }, includeDurationMs: true }),
      });
      expect(timed.model!.truncated).toBe('maxDurationMs');
      expect(timed.model!.exhaustive).toBe(false);
      expect(typeof timed.model!.durationMs).toBe('number');
    } finally {
      spy.mockRestore();
    }
  });

  test('fails closed on thrown/malformed judge or derive, resource limits, and non-transition kinds', () => {
    const simpleModel: ProvePolicyModelOptions<{ n: number }, number> = {
      initialStates: [{ n: 0 }],
      actions: () => [1],
      apply: (s, a) => ({ n: s.n + a }),
      toTransition: (s, _a, next) => ({ before: s, after: next, input: {} }),
      stateKey: (s) => String(s.n),
      invariants: [],
    };

    const thrown = runModelCheck(simpleModel, {
      hasDerive: false,
      judge: () => { throw new Error('boom'); },
    });
    expect(thrown.ok).toBe(false);
    expect(thrown.counterexample?.kind).toBe('runtime-error');
    expect(thrown.counterexample?.name).toBe('judge-error');

    for (const bad of [null, 'ok', [], { ok: 'true' }, {}]) {
      const res = runModelCheck(simpleModel, { hasDerive: false, judge: () => bad });
      expect(res.ok).toBe(false);
      expect(res.counterexample?.kind).toBe('runtime-error');
      expect(res.counterexample?.name).toBe('malformed-verdict');
    }

    const deriveThrows = runModelCheck(
      { ...simpleModel, deriveInvariants: [{ name: 'd', check: () => true }] },
      { hasDerive: true, judge: () => ({ ok: true }), derive: () => { throw new Error('derive crash'); } },
    );
    expect(deriveThrows.ok).toBe(false);
    expect(deriveThrows.counterexample?.kind).toBe('runtime-error');
    expect(deriveThrows.counterexample?.name).toBe('derive-error');

    const limitPolicy = `
      use extension bounded;
      transition Over {
        require cap { return bounded.count(before.items, x => x > 0, 2) <= 2; }
      }
    `;
    const limitRes = provePolicy(limitPolicy, {
      fuzz: { enabled: false },
      model: {
        initialStates: [{ items: [1, 2, 3] }],
        actions: () => [1],
        apply: (s) => s,
        toTransition: (s) => ({ before: s, after: s, input: {} }),
        stateKey: () => 's0',
        invariants: [],
      },
    });
    expect(limitRes.ok).toBe(false);
    expect(limitRes.model!.counterexample?.kind).toBe('runtime-error');
    expect(limitRes.model!.counterexample?.name).toBe('resource-limit');
    expect(limitRes.model!.counterexample?.trace?.outcome).toBe('resource-limit');

    const fnRes = provePolicy('function add(x) { return x + 1; }', {
      fuzz: { enabled: false },
      model: simpleModel,
    });
    expect(fnRes.ok).toBe(false);
    expect(fnRes.model!.ok).toBe(false);
    expect(fnRes.model!.counterexample?.kind).toBe('config-error');
    expect(fnRes.model!.counterexample?.name).toBe('unsupported-kind');
  });

  test('paritySample checks reachable transitions across split/target evaluators and stays deterministic', () => {
    const counter = `
      transition Counter {
        require inc {
          return before.count is int && after.count is int
            && before.count >= 0 && before.count < 3
            && after.count == before.count + 1;
        }
      }
    `;
    const run = () =>
      provePolicy(counter, {
        firestore: { 'before.count': 'resource.data.count', 'after.count': 'request.resource.data.count' },
        rtdb: { 'before.count': 'data', 'after.count': 'newData' },
        fuzz: { enabled: false },
        model: {
          initialStates: [{ count: 0 }],
          actions: () => [1, 2],
          apply: (s, d) => ({ count: s.count + d }),
          toTransition: (s, _d, next) => ({ before: s, after: next, input: {} }),
          stateKey: (s) => String(s.count),
          invariants: [{ name: 'max3', check: (s) => s.count <= 3 }],
          paritySample: 6,
        },
      });
    const r1 = run();
    const r2 = run();
    expect(r1.ok).toBe(true);
    expect(r1.model!.paritySampled).toBe(6);
    expect(r1.model!.durationMs).toBeUndefined();
    expect(r1.split?.firestore?.checked).toBe(6);
    expect(r1.split?.firestore?.pathCounts.allow).toBeGreaterThan(0);
    expect(r1.split?.firestore?.pathCounts.deny).toBeGreaterThan(0);
    expect(r1.split?.rtdb?.checked).toBe(6);
    expect(JSON.stringify(r1)).toBe(JSON.stringify(r2));

    // Parity failure flips model.ok to false with a counterexample.
    const diverged = runModelCheck(
      {
        initialStates: [{ n: 0 }],
        actions: () => [1],
        apply: (s) => s,
        toTransition: (s) => ({ before: s, after: s, input: {} }),
        stateKey: () => '0',
        invariants: [],
        paritySample: 2,
      },
      {
        hasDerive: false,
        judge: () => ({ ok: true }),
        checkParity: () => ({ ok: false, message: 'standalone disagreed with interpreter' }),
      },
    );
    expect(diverged.ok).toBe(false);
    expect(diverged.counterexample?.name).toBe('parity-divergence');
  });
});
