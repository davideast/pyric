import { describe, expect, spyOn, test } from 'bun:test';
import {
  checkPolicyIR,
  parsePolicyIR,
  provePolicy,
  type ExportFuzzCoverage,
  type PolicyValueSchema,
  type ProveFuzzCoverage,
  type ProvePolicySchema,
} from '../../src/policy/index.js';
import { inferPolicyFuzzHints } from '../../src/policy/fuzz-infer.js';
import { generateFromSchema, type ValuePools } from '../../src/policy/fuzz-schema.js';
import { MAX_FUZZ_CASES, mulberry32 } from '../../src/policy/prove-helpers.js';

const CLAIM_ITEM_SOURCE = `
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

const CLAIM_ENTRY_SCHEMA: PolicyValueSchema = {
  type: 'object',
  properties: {
    itemId: { type: 'enum', values: ['i1', 'i2', 'i3'] },
    uid: { type: 'enum', values: ['u1', 'u2'] },
  },
  required: ['itemId', 'uid'],
};

const CLAIM_SCHEMA: ProvePolicySchema = {
  before: {
    type: 'object',
    properties: {
      claims: { type: 'array', items: CLAIM_ENTRY_SCHEMA, minItems: 0, maxItems: 5 },
    },
    required: ['claims'],
  },
  after: {
    type: 'object',
    properties: {
      claims: { type: 'array', items: CLAIM_ENTRY_SCHEMA, minItems: 0, maxItems: 6 },
    },
    required: ['claims'],
  },
  input: {
    type: 'object',
    properties: {
      uid: { type: 'string', minLength: 1, maxLength: 8 },
      itemId: { type: 'string', minLength: 1, maxLength: 8 },
    },
    required: ['uid', 'itemId'],
  },
};

const ALL_CLAIM_REQS = ['signedIn', 'validItem', 'uniquePerItem', 'maxPerUser', 'recordsClaim'];

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

describe('provePolicy guided fuzzing (#3695)', () => {
  test('ClaimItem repro reaches ALLOW and cleanly denies all 5 requirements without schema', () => {
    const report = provePolicy(CLAIM_ITEM_SOURCE, {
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
    });
    expect(report.ok).toBe(true);
    expect(report.fuzz.casesRequested).toBe(5000);
    expect(report.fuzz.casesRun).toBe(MAX_FUZZ_CASES);
    expect(report.fuzz.clamped).toBe(true);
    expect(report.fuzz.timedOut).toBeUndefined();
    expect(report.fuzz.divergences).toEqual([]);
    const cov: ProveFuzzCoverage | undefined = report.fuzz.coverage;
    expect(cov).toBeDefined();
    expect(cov!.allowCount).toBeGreaterThan(0);
    expect(cov!.deniedRequirements).toEqual(ALL_CLAIM_REQS);
    expect(cov!.unexercisedRequirements).toEqual([]);
    expect(cov!.warnings.some((w) => w.includes('clamped to 2000'))).toBe(true);
  });

  test('ClaimItem reaches ALLOW and maxPerUser deny with explicit schema and with zero scenarios', () => {
    const withSchema = provePolicy(CLAIM_ITEM_SOURCE, {
      schema: CLAIM_SCHEMA,
      fuzz: { seed: 1337, cases: 5000, includeAdversarial: true },
    });
    expect(withSchema.ok).toBe(true);
    expect(withSchema.fuzz.casesRequested).toBe(5000);
    expect(withSchema.fuzz.casesRun).toBe(2000);
    expect(withSchema.fuzz.clamped).toBe(true);
    expect(withSchema.fuzz.coverage!.allowCount).toBeGreaterThan(0);
    expect(withSchema.fuzz.coverage!.deniedRequirements).toContain('maxPerUser');
    expect(withSchema.fuzz.coverage!.warnings.some((w) => w.includes('clamped to 2000'))).toBe(true);

    // Pure IR-guided (no schema, no scenarios) also reaches ALLOW and every requirement.
    const zeroConfig = provePolicy(CLAIM_ITEM_SOURCE, {
      fuzz: { seed: 1337, cases: 500, includeAdversarial: true },
    });
    expect(zeroConfig.ok).toBe(true);
    expect(zeroConfig.fuzz.coverage!.allowCount).toBeGreaterThan(0);
    expect(zeroConfig.fuzz.coverage!.deniedRequirements).toEqual(ALL_CLAIM_REQS);
    expect(zeroConfig.fuzz.clamped).toBeUndefined();
    expect(zeroConfig.fuzz.casesRequested).toBe(500);
  });

  test('explicit schema respects every descriptor kind, bounds, and partial-schema fallback', () => {
    const pools: ValuePools = {
      strings: ['', 'u1', 'u2', 'alpha'],
      nonEmptyStrings: ['u1', 'u2', 'alpha'],
      ints: [-5, 0, 1, 2, 10],
      floats: [0.5, 2.5],
    };
    const next = mulberry32(77);
    const schema: PolicyValueSchema = {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 3, maxLength: 6 },
        count: { type: 'int', min: 10, max: 12 },
        ratio: { type: 'number', min: 0.5, max: 1.5 },
        active: { type: 'boolean' },
        empty: { type: 'null' },
        role: { type: 'enum', values: ['user', 'admin'] },
        note: { type: 'string', minLength: 1, maxLength: 4, nullable: true },
        tags: { type: 'array', items: { type: 'string', minLength: 2, maxLength: 2 }, minItems: 2, maxItems: 3 },
        extra: { type: 'union', oneOf: [{ type: 'int', min: 1, max: 1 }, { type: 'boolean' }] },
        optional: { type: 'int', min: 0, max: 1 },
      },
      required: ['id', 'count', 'ratio', 'active', 'empty', 'role', 'note', 'tags', 'extra'],
    };

    let sawNullNote = false;
    let sawOmittedOptional = false;
    for (let i = 0; i < 80; i++) {
      const v = generateFromSchema(schema, pools, next) as Record<string, unknown>;
      expect(typeof v.id).toBe('string');
      expect((v.id as string).length).toBeGreaterThanOrEqual(3);
      expect((v.id as string).length).toBeLessThanOrEqual(6);
      expect(Number.isInteger(v.count)).toBe(true);
      expect(v.count as number).toBeGreaterThanOrEqual(10);
      expect(v.count as number).toBeLessThanOrEqual(12);
      expect(v.ratio as number).toBeGreaterThanOrEqual(0.5);
      expect(v.ratio as number).toBeLessThanOrEqual(1.5);
      expect(typeof v.active).toBe('boolean');
      expect(v.empty).toBeNull();
      expect(['user', 'admin']).toContain(v.role as string);
      if (v.note === null) sawNullNote = true;
      else expect(typeof v.note).toBe('string');
      expect(Array.isArray(v.tags)).toBe(true);
      expect((v.tags as unknown[]).length).toBeGreaterThanOrEqual(2);
      expect((v.tags as unknown[]).length).toBeLessThanOrEqual(3);
      expect(v.extra === 1 || typeof v.extra === 'boolean').toBe(true);
      if (!Object.hasOwn(v, 'optional')) sawOmittedOptional = true;
    }
    expect(sawNullNote).toBe(true);
    expect(sawOmittedOptional).toBe(true);

    // Partial schema (only input specified) keeps IR inference for before and after.
    const partial = provePolicy(CLAIM_ITEM_SOURCE, {
      schema: { input: CLAIM_SCHEMA.input },
      fuzz: { seed: 19, cases: 120, includeAdversarial: false },
    });
    expect(partial.ok).toBe(true);
    expect(partial.fuzz.coverage!.allowCount).toBeGreaterThan(0);
    expect(partial.fuzz.coverage!.evalErrorCount).toBe(0);
  });

  test('IR inference extracts bounded.* lambda fields, methods, type guards, and int boundaries', () => {
    const src = `
      use extension bounded;
      use extension methods;
      transition UpdateItems {
        require checks {
          return input.name.trim().lower() == 'ok'
            && input.tags.hasAny(['a', 'b'])
            && input.meta.get('tier', 0) == 1
            && input.flag is bool
            && input.score is float
            && input.note == null
            && input.extra is map
            && input.limit < 10
            && bounded.all(before.items, it => it.owner == input.uid && it.qty >= 1, 8)
            && bounded.fold(before.items, 0, (acc, it) => acc + it.qty, 8) >= 0
            && after.count == before.count + 1;
        }
      }
    `;
    const checked = checkPolicyIR(parsePolicyIR(src, 'transition'));
    const hints = inferPolicyFuzzHints(checked);
    const items = hints.transitionRoots.before.fields.get('items');
    expect(items?.kinds.has('array')).toBe(true);
    expect(items?.maxItems).toBe(8);
    expect(items?.item?.fields.has('owner')).toBe(true);
    expect(items?.item?.fields.has('qty')).toBe(true);
    expect(items?.item?.fields.get('owner')?.eqGroup).toBeDefined();
    expect(items?.item?.fields.get('owner')?.eqGroup).toBe(
      hints.transitionRoots.input.fields.get('uid')?.eqGroup,
    );
    expect(hints.transitionRoots.input.fields.get('name')?.kinds.has('string')).toBe(true);
    expect(hints.transitionRoots.input.fields.get('tags')?.kinds.has('array')).toBe(true);
    expect(hints.transitionRoots.input.fields.get('meta')?.fields.has('tier')).toBe(true);
    expect(hints.transitionRoots.input.fields.get('flag')?.kinds.has('boolean')).toBe(true);
    expect(hints.transitionRoots.input.fields.get('score')?.kinds.has('float')).toBe(true);
    expect(hints.transitionRoots.input.fields.get('note')?.kinds.has('null')).toBe(true);
    expect(hints.transitionRoots.input.fields.get('extra')?.kinds.has('object')).toBe(true);
    expect(hints.ints).toContain(9);
    expect(hints.ints).toContain(10);
    expect(hints.ints).toContain(11);
    expect(hints.strings).toContain('ok');
    expect(hints.valueDeltas).toEqual([{ target: 'after.count', source: 'before.count', delta: 1 }]);
  });

  test('scenario-seed mutation never mutates caller objects and skips hostile getters or cycles', () => {
    const seedTx = deepFreeze({
      before: { claims: [{ itemId: 'i1', uid: 'u1' }] },
      after: { claims: [{ itemId: 'i1', uid: 'u1' }, { itemId: 'i2', uid: 'u1' }] },
      input: { uid: 'u1', itemId: 'i2' },
    });
    const snapshot = JSON.stringify(seedTx);

    let getterCalls = 0;
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, 'uid', {
      enumerable: true,
      get() {
        getterCalls++;
        throw new Error('hostile getter invoked');
      },
    });
    const cyclic: Record<string, unknown> = { claims: [] };
    cyclic.self = cyclic;

    const report = provePolicy(CLAIM_ITEM_SOURCE, {
      scenarios: [
        { name: 'frozen valid', transition: seedTx, expectOk: true },
        { name: 'hostile getter', transition: { before: { claims: [] }, after: { claims: [] }, input: hostile }, expectError: true },
        { name: 'cyclic', transition: { before: cyclic, after: { claims: [] }, input: { uid: 'u1', itemId: 'i1' } }, expectError: true },
      ],
      fuzz: { seed: 21, cases: 100, includeAdversarial: true },
    });
    expect(JSON.stringify(seedTx)).toBe(snapshot);
    expect(getterCalls).toBe(0);
    expect(report.fuzz.casesRun).toBe(100);
    expect(report.fuzz.coverage!.allowCount).toBeGreaterThan(0);

    // Function scenario args are also deep-cloned without mutating caller objects.
    const seedArgs = deepFreeze([{ items: [{ qty: 2 }], active: true }]);
    const argsSnapshot = JSON.stringify(seedArgs);
    const fnReport = provePolicy(
      `
      use extension bounded;
      function totalQty(doc) {
        return doc.active ? bounded.fold(doc.items, 0, (a, x) => a + x.qty, 8) : 0;
      }
      `,
      {
        scenarios: [{ name: 'seed', args: seedArgs, expectValue: 2 }],
        fuzz: { seed: 5, cases: 40, includeAdversarial: false },
      },
    );
    expect(JSON.stringify(seedArgs)).toBe(argsSnapshot);
    expect(fnReport.ok).toBe(true);
    expect(fnReport.fuzz.coverage!.okCount).toBeGreaterThan(0);
  });

  test('reports casesRequested, clamped (including static-check failure), and timedOut warnings', () => {
    const invalid = provePolicy('transition Broken { require r { return ; } }', {
      fuzz: { seed: 3, cases: 3500 },
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.staticCheck.ok).toBe(false);
    expect(invalid.fuzz.casesRequested).toBe(3500);
    expect(invalid.fuzz.casesRun).toBe(0);
    expect(invalid.fuzz.clamped).toBe(true);

    const negative = provePolicy('transition Ok { require r { return true; } }', {
      fuzz: { cases: -5, maxDurationMs: 10 },
    });
    expect(negative.fuzz.casesRequested).toBe(-5);
    expect(negative.fuzz.casesRun).toBe(0);
    expect(negative.fuzz.clamped).toBe(true);
    expect(negative.fuzz.coverage!.warnings.some((w) => w.includes('fuzz.cases (-5) was clamped to 0'))).toBe(true);
    expect(negative.fuzz.coverage!.warnings.some((w) => w.includes('maxDurationMs (10) was clamped to 100'))).toBe(true);

    // Deterministic timeout trigger: advance Date.now past the 100 ms deadline after 3 iterations.
    let now = 1_000_000;
    const spy = spyOn(Date, 'now').mockImplementation(() => {
      const cur = now;
      now += 40;
      return cur;
    });
    try {
      const timed = provePolicy('transition Ok { require r { return input.x is int; } }', {
        fuzz: { seed: 11, cases: 50, maxDurationMs: 100 },
      });
      expect(timed.fuzz.casesRequested).toBe(50);
      expect(timed.fuzz.casesRun).toBeGreaterThan(0);
      expect(timed.fuzz.casesRun).toBeLessThan(50);
      expect(timed.fuzz.timedOut).toBe(true);
      expect(timed.fuzz.clamped).toBeUndefined();
      expect(timed.fuzz.coverage!.warnings.some((w) => w.includes('stopped early') && w.includes('maxDurationMs'))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  test('separates boolean denies from eval-error and fatal hits and refines 0/N ALLOW warning', () => {
    const errOnly = `
      transition ErrOnly {
        require boom { return (1 / 0) == 1; }
      }
    `;
    const errReport = provePolicy(errOnly, { fuzz: { seed: 1, cases: 12 } });
    expect(errReport.ok).toBe(true);
    expect(errReport.fuzz.coverage!.exercisedRequirements).toEqual(['boom']);
    expect(errReport.fuzz.coverage!.deniedRequirements).toEqual([]);
    expect(errReport.fuzz.coverage!.evalErrorRequirements).toEqual(['boom']);
    expect(errReport.fuzz.coverage!.warnings.some((w) => w.includes('only by eval-error/fatal'))).toBe(true);

    const fatalOnly = `
      use extension bounded;
      transition FatalOnly {
        require overCap { return bounded.count([1, 2, 3], x => x > 0, 2) == 3; }
      }
    `;
    const fatalReport = provePolicy(fatalOnly, { fuzz: { seed: 1, cases: 8 } });
    expect(fatalReport.fuzz.coverage!.resourceLimitCount).toBe(8);
    expect(fatalReport.fuzz.coverage!.deniedRequirements).toEqual([]);
    expect(fatalReport.fuzz.coverage!.evalErrorRequirements).toEqual(['overCap']);
    expect(fatalReport.fuzz.coverage!.exercisedRequirements).toEqual(['overCap']);

    // Passing ALLOW scenario whose single-step mutations never match a tight regex-free constraint.
    const needle = `
      transition Needle {
        require exact { return input.a is int && input.a * input.a == 1000000 && input.a > 0; }
      }
    `;
    const withScenario = provePolicy(needle, {
      scenarios: [{ name: 'hit', transition: { before: {}, after: {}, input: { a: 1000 } }, expectOk: true }],
      fuzz: { seed: 1, cases: 1, includeAdversarial: false },
      schema: { input: { type: 'object', properties: { a: { type: 'int', min: 1, max: 5 } }, required: ['a'] } },
    });
    expect(withScenario.fuzz.coverage!.allowCount).toBe(0);
    expect(withScenario.fuzz.coverage!.warnings.some((w) => w.includes('despite passing scenarios'))).toBe(true);
  });

  test('enforces opt-in requireAllow, requireOk, and requireFullCoverage gates (default false)', () => {
    const denyAll = 'transition DenyAll { require no { return false; } }';
    expect(provePolicy(denyAll, { fuzz: { seed: 1, cases: 10 } }).ok).toBe(true);
    const strictDeny = provePolicy(denyAll, { fuzz: { seed: 1, cases: 10, requireAllow: true } });
    expect(strictDeny.ok).toBe(false);
    expect(strictDeny.fuzz.coverage!.warnings.some((w) => w.includes('requireAllow'))).toBe(true);

    // requireFullCoverage rejects eval-error-only requirement hits, and accepts clean denies alongside adversarial errors.
    const errOnly = 'transition ErrOnly { require boom { return (1 / 0) == 1; } }';
    const strictErr = provePolicy(errOnly, { fuzz: { seed: 1, cases: 10, requireFullCoverage: true } });
    expect(strictErr.ok).toBe(false);
    expect(strictErr.fuzz.coverage!.warnings.some((w) => w.includes('requireFullCoverage'))).toBe(true);

    const strictClaim = provePolicy(CLAIM_ITEM_SOURCE, {
      fuzz: { seed: 1337, cases: 500, includeAdversarial: true, requireAllow: true, requireFullCoverage: true },
    });
    expect(strictClaim.ok).toBe(true);
    expect(strictClaim.fuzz.coverage!.evalErrorRequirements!.length).toBeGreaterThan(0);

    const alwaysErrFn = 'function bad(x) { return (x is int ? 1 : 2) / 0; }';
    expect(provePolicy(alwaysErrFn, { fuzz: { seed: 1, cases: 8 } }).ok).toBe(true);
    const strictFn = provePolicy(alwaysErrFn, { fuzz: { seed: 1, cases: 8, requireOk: true } });
    expect(strictFn.ok).toBe(false);
    expect(strictFn.fuzz.coverage!.warnings.some((w) => w.includes('requireOk'))).toBe(true);

    const twoExports = `
      use extension bounded;
      export function first(x) { return x is int ? x + 1 : 0; }
      export function second(x) { return x is int ? x + 2 : 0; }
    `;
    const partialMod = provePolicy(twoExports, { fuzz: { seed: 1, cases: 1, requireFullCoverage: true } });
    expect(partialMod.staticCheck.ok).toBe(true);
    expect(partialMod.ok).toBe(false);
    expect(partialMod.fuzz.coverage!.warnings.some((w) => w.includes('requireFullCoverage') && w.includes('second'))).toBe(true);
    const fullMod = provePolicy(twoExports, { fuzz: { seed: 1, cases: 4, requireOk: true, requireFullCoverage: true } });
    expect(fullMod.ok).toBe(true);
  });

  test('supports function and module schemas (args and functions) and preserves adversarial lane', () => {
    const fnSrc = `
      function calc(user, delta) {
        return user.active && user.score >= 10 ? user.score + delta : 0;
      }
    `;
    const fnStrict = provePolicy(fnSrc, {
      schema: {
        args: [
          {
            type: 'object',
            properties: {
              active: { type: 'boolean' },
              score: { type: 'int', min: 10, max: 20 },
            },
            required: ['active', 'score'],
          },
          { type: 'int', min: 1, max: 5 },
        ],
      },
      fuzz: { seed: 9, cases: 30, includeAdversarial: false, requireOk: true },
    });
    expect(fnStrict.ok).toBe(true);
    expect(fnStrict.fuzz.coverage!.okCount).toBe(30);
    expect(fnStrict.fuzz.coverage!.evalErrorCount).toBe(0);

    const fnAdv = provePolicy(fnSrc, {
      schema: {
        args: [
          { type: 'object', properties: { active: { type: 'boolean' }, score: { type: 'int', min: 10, max: 20 } }, required: ['active', 'score'] },
          { type: 'int', min: 1, max: 5 },
        ],
      },
      fuzz: { seed: 9, cases: 30, includeAdversarial: true },
    });
    expect(fnAdv.ok).toBe(true);
    expect(fnAdv.fuzz.coverage!.okCount).toBeGreaterThan(0);
    expect(fnAdv.fuzz.coverage!.evalErrorCount).toBeGreaterThan(0);

    const modSrc = `
      use extension bounded;
      export function countActive(users) {
        return bounded.count(users, u => u.active == true, 16);
      }
      export function labelItem(item) {
        return item.code;
      }
    `;
    const modReport = provePolicy(modSrc, {
      schema: {
        functions: {
          countActive: [{
            type: 'array',
            items: { type: 'object', properties: { active: { type: 'boolean' } }, required: ['active'] },
            minItems: 0,
            maxItems: 4,
          }],
          labelItem: [{
            type: 'object',
            properties: { code: { type: 'enum', values: ['a', 'b'] } },
            required: ['code'],
          }],
        },
      },
      fuzz: { seed: 4, cases: 20, includeAdversarial: false, requireOk: true, requireFullCoverage: true },
    });
    expect(modReport.ok).toBe(true);
    const byExport: Record<string, ExportFuzzCoverage> = modReport.fuzz.coverage!.byExport!;
    expect(byExport.countActive!.ok).toBe(10);
    expect(byExport.labelItem!.ok).toBe(10);
  });

  test('blocks forbidden prototype keys in schemas and seeds and stays deterministic', () => {
    const evilProps = JSON.parse(
      '{"__proto__":{"type":"object","properties":{"polluted":{"type":"boolean"}}},"constructor":{"type":"string"},"prototype":{"type":"string"},"uid":{"type":"string","minLength":1}}',
    ) as Record<string, PolicyValueSchema>;
    const pools: ValuePools = { strings: ['u1'], nonEmptyStrings: ['u1'], ints: [1], floats: [0.5] };
    const generated = generateFromSchema(
      { type: 'object', properties: evilProps, required: ['__proto__', 'constructor', 'prototype', 'uid'] },
      pools,
      mulberry32(1),
    ) as Record<string, unknown>;
    expect(Object.hasOwn(generated, '__proto__')).toBe(false);
    expect(Object.hasOwn(generated, 'constructor')).toBe(false);
    expect(Object.hasOwn(generated, 'prototype')).toBe(false);
    expect(generated.uid).toBe('u1');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const r1 = provePolicy(CLAIM_ITEM_SOURCE, {
      schema: CLAIM_SCHEMA,
      fuzz: { seed: 2026, cases: 200, includeAdversarial: true },
      scenarios: [{
        name: 'seed',
        transition: { before: { claims: [] }, after: { claims: [{ itemId: 'i1', uid: 'u1' }] }, input: { uid: 'u1', itemId: 'i1' } },
        expectOk: true,
      }],
    });
    const r2 = provePolicy(CLAIM_ITEM_SOURCE, {
      schema: CLAIM_SCHEMA,
      fuzz: { seed: 2026, cases: 200, includeAdversarial: true },
      scenarios: [{
        name: 'seed',
        transition: { before: { claims: [] }, after: { claims: [{ itemId: 'i1', uid: 'u1' }] }, input: { uid: 'u1', itemId: 'i1' } },
        expectOk: true,
      }],
    });
    expect(JSON.stringify(r1)).toBe(JSON.stringify(r2));
  });
});
