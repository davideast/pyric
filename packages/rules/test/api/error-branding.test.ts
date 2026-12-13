import { afterAll, describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assertCase,
  canonicalRtdbExpression,
  firestoreRules,
  RtdbExpressionSyntaxError,
  RulesAssertionError,
  RulesCompileError,
  RulesUnsupportedError,
  type FirestoreCase,
} from '../../src/index.js';
import {
  createPolicyGuard,
  jsonBodyExtractor,
  PolicyDeniedError,
  PolicyPayloadTooLargeError,
  type DeniedVerdict,
} from '../../src/policy/index.js';

const DENY_RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /docs/{docId} {
      allow get: if false;
    }
  }
}`;

const ABSTAIN_RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /docs/{docId} {
      allow get: if foo.bar();
    }
  }
}`;

const SAMPLE_VERDICT: DeniedVerdict = {
  ok: false,
  requirement: 'checkOwner',
  location: 'transition updateItem',
  reason: 'condition returned false',
};

const SIMPLE_POLICY = `transition updateItem {
  require checkOwner {
    return after.owner == input.uid;
  }
}`;

const ALL_CTORS = [
  { name: 'RulesCompileError', ctor: RulesCompileError, make: () => new RulesCompileError('compile failed', []) },
  { name: 'RulesAssertionError', ctor: RulesAssertionError, make: () => new RulesAssertionError('assertion failed') },
  { name: 'RulesUnsupportedError', ctor: RulesUnsupportedError, make: () => new RulesUnsupportedError('unsupported') },
  { name: 'RtdbExpressionSyntaxError', ctor: RtdbExpressionSyntaxError, make: () => new RtdbExpressionSyntaxError('a = 1', 'bad token') },
  { name: 'PolicyDeniedError', ctor: PolicyDeniedError, make: () => new PolicyDeniedError(SAMPLE_VERDICT) },
  { name: 'PolicyPayloadTooLargeError', ctor: PolicyPayloadTooLargeError, make: () => new PolicyPayloadTooLargeError(1024) },
] as const;

const dupDirs: string[] = [];

function createSecondRulesCopy(): { rootUrl: string; policyUrl: string } {
  const pkgRoot = resolve(import.meta.dir, '../..');
  const dupRoot = mkdtempSync(join(tmpdir(), 'pyric-rules-copy-'));
  dupDirs.push(dupRoot);
  cpSync(join(pkgRoot, 'src'), join(dupRoot, 'src'), { recursive: true });
  const localNodeModules = join(pkgRoot, 'node_modules');
  const nodeModulesTarget = existsSync(localNodeModules) ? localNodeModules : resolve(pkgRoot, '../../node_modules');
  symlinkSync(nodeModulesTarget, join(dupRoot, 'node_modules'), 'dir');
  return {
    rootUrl: pathToFileURL(join(dupRoot, 'src/index.ts')).href,
    policyUrl: pathToFileURL(join(dupRoot, 'src/policy/index.ts')).href,
  };
}

afterAll(() => {
  for (const dir of dupDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function captureThrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error('Expected function to throw');
}

describe('public rules error branding', () => {
  test('same-copy instanceof holds only for each matching error class', () => {
    for (const entry of ALL_CTORS) {
      const err = entry.make();
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(entry.ctor);
      expect(Object.keys(err)).not.toContain('brand');
      for (const other of ALL_CTORS) {
        expect(err instanceof other.ctor).toBe(other.ctor === entry.ctor);
      }
    }
  });

  test('non-error values and detached hasInstance checks return false without throwing', () => {
    const nonErrors: unknown[] = [
      null,
      undefined,
      0,
      42,
      '',
      'RulesCompileError',
      true,
      false,
      Symbol('err'),
      {},
      Object.create(null),
      new Error('plain error'),
    ];
    for (const { ctor } of ALL_CTORS) {
      for (const value of nonErrors) {
        expect(value instanceof ctor).toBe(false);
      }
      const detached = ctor[Symbol.hasInstance];
      expect(detached.call(undefined, new Error('plain'))).toBe(false);
    }
  });

  test('subclasses keep native instanceof direction and do not match base instances', () => {
    class SubCompileError extends RulesCompileError {}
    class SubAssertionError extends RulesAssertionError {}
    class SubUnsupportedError extends RulesUnsupportedError {}
    class SubRtdbSyntaxError extends RtdbExpressionSyntaxError {}
    class SubPolicyDeniedError extends PolicyDeniedError {}
    class SubPolicyTooLargeError extends PolicyPayloadTooLargeError {}

    const pairs = [
      { base: new RulesCompileError('b', []), sub: new SubCompileError('s', []), Base: RulesCompileError, Sub: SubCompileError },
      { base: new RulesAssertionError('b'), sub: new SubAssertionError('s'), Base: RulesAssertionError, Sub: SubAssertionError },
      { base: new RulesUnsupportedError('b'), sub: new SubUnsupportedError('s'), Base: RulesUnsupportedError, Sub: SubUnsupportedError },
      { base: new RtdbExpressionSyntaxError('x', 'b'), sub: new SubRtdbSyntaxError('x', 's'), Base: RtdbExpressionSyntaxError, Sub: SubRtdbSyntaxError },
      { base: new PolicyDeniedError(SAMPLE_VERDICT), sub: new SubPolicyDeniedError(SAMPLE_VERDICT), Base: PolicyDeniedError, Sub: SubPolicyDeniedError },
      { base: new PolicyPayloadTooLargeError(16), sub: new SubPolicyTooLargeError(16), Base: PolicyPayloadTooLargeError, Sub: SubPolicyTooLargeError },
    ];

    for (const { base, sub, Base, Sub } of pairs) {
      expect(sub instanceof Base).toBe(true);
      expect(sub instanceof Sub).toBe(true);
      expect(base instanceof Base).toBe(true);
      expect(base instanceof Sub).toBe(false);
    }
  });

  test('second loaded package copy preserves instanceof across copies and rejects cross-class matches', async () => {
    const { rootUrl, policyUrl } = createSecondRulesCopy();
    const copy2Root = (await import(rootUrl)) as typeof import('../../src/index.js');
    const copy2Policy = (await import(policyUrl)) as typeof import('../../src/policy/index.js');

    // Confirm a genuinely distinct module graph was loaded (not the cached primary classes).
    expect(copy2Root.RulesCompileError).not.toBe(RulesCompileError);
    expect(copy2Root.RulesAssertionError).not.toBe(RulesAssertionError);
    expect(copy2Root.RulesUnsupportedError).not.toBe(RulesUnsupportedError);
    expect(copy2Root.RtdbExpressionSyntaxError).not.toBe(RtdbExpressionSyntaxError);
    expect(copy2Policy.PolicyDeniedError).not.toBe(PolicyDeniedError);
    expect(copy2Policy.PolicyPayloadTooLargeError).not.toBe(PolicyPayloadTooLargeError);

    const copy2Entries = [
      { primary: RulesCompileError, dup: copy2Root.RulesCompileError, make: () => new copy2Root.RulesCompileError('dup compile', []) },
      { primary: RulesAssertionError, dup: copy2Root.RulesAssertionError, make: () => new copy2Root.RulesAssertionError('dup assert') },
      { primary: RulesUnsupportedError, dup: copy2Root.RulesUnsupportedError, make: () => new copy2Root.RulesUnsupportedError('dup unsupported') },
      { primary: RtdbExpressionSyntaxError, dup: copy2Root.RtdbExpressionSyntaxError, make: () => new copy2Root.RtdbExpressionSyntaxError('a = 1', 'dup syntax') },
      { primary: PolicyDeniedError, dup: copy2Policy.PolicyDeniedError, make: () => new copy2Policy.PolicyDeniedError(SAMPLE_VERDICT) },
      { primary: PolicyPayloadTooLargeError, dup: copy2Policy.PolicyPayloadTooLargeError, make: () => new copy2Policy.PolicyPayloadTooLargeError(512) },
    ] as const;

    for (const entry of copy2Entries) {
      const fromCopy2 = entry.make();
      expect(fromCopy2 instanceof entry.dup).toBe(true);
      expect(fromCopy2 instanceof entry.primary).toBe(true);
      expect(fromCopy2).toBeInstanceOf(entry.primary);
      expect(() => { throw fromCopy2; }).toThrow(entry.primary);

      for (const other of copy2Entries) {
        expect(fromCopy2 instanceof other.primary).toBe(other.primary === entry.primary);
      }
    }

    // Subclass from copy 2 still matches copy 1's base class, while copy 2 base does not match copy 1 subclass.
    class Copy1SubCompile extends RulesCompileError {}
    class Copy2SubCompile extends copy2Root.RulesCompileError {}
    expect(new Copy2SubCompile('sub', []) instanceof RulesCompileError).toBe(true);
    expect(new copy2Root.RulesCompileError('base', []) instanceof Copy1SubCompile).toBe(false);

    // End-to-end thrown errors from copy 2 match copy 1's error classes (and vice versa).
    const compileErr = captureThrown(() => copy2Root.firestoreRules('not valid rules'));
    expect(compileErr instanceof RulesCompileError).toBe(true);
    expect(compileErr instanceof RulesAssertionError).toBe(false);
    expect(compileErr instanceof RulesUnsupportedError).toBe(false);

    const denyRuleset = copy2Root.firestoreRules(DENY_RULES);
    const failCase: FirestoreCase = {
      description: 'expected allow on deny rule',
      expectation: 'ALLOW',
      method: 'get',
      path: 'docs/d1',
    };
    const assertErr = captureThrown(() => copy2Root.assertCase(denyRuleset, failCase));
    expect(assertErr instanceof RulesAssertionError).toBe(true);
    expect(assertErr instanceof RulesCompileError).toBe(false);
    expect(assertErr instanceof RulesUnsupportedError).toBe(false);

    const abstainRuleset = copy2Root.firestoreRules(ABSTAIN_RULES);
    const abstainCase: FirestoreCase = {
      description: 'abstain on unknown namespace',
      expectation: 'ALLOW',
      method: 'get',
      path: 'docs/d1',
    };
    const unsupportedErr = captureThrown(() => copy2Root.assertCase(abstainRuleset, abstainCase));
    expect(unsupportedErr instanceof RulesUnsupportedError).toBe(true);
    expect(unsupportedErr instanceof RulesAssertionError).toBe(false);
    expect(unsupportedErr instanceof RulesCompileError).toBe(false);

    const syntaxErr = captureThrown(() => copy2Root.canonicalRtdbExpression('auth.uid = 1'));
    expect(syntaxErr instanceof RtdbExpressionSyntaxError).toBe(true);
    expect(syntaxErr instanceof RulesCompileError).toBe(false);

    const copy2Guard = copy2Policy.createPolicyGuard(SIMPLE_POLICY);
    const deniedErr = captureThrown(() => copy2Guard.assert({ before: {}, after: { owner: 'alice' }, input: { uid: 'bob' } }));
    expect(deniedErr instanceof PolicyDeniedError).toBe(true);
    expect(deniedErr instanceof PolicyPayloadTooLargeError).toBe(false);

    const copy2Extract = copy2Policy.jsonBodyExtractor({ maxBodyBytes: 8 });
    let tooLargeErr: unknown;
    try {
      await copy2Extract(
        new Request('https://example.com/update', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ before: {}, after: { owner: 'alice' }, input: { uid: 'alice' } }),
        }),
      );
    } catch (err) {
      tooLargeErr = err;
    }
    expect(tooLargeErr instanceof PolicyPayloadTooLargeError).toBe(true);
    expect(tooLargeErr instanceof PolicyDeniedError).toBe(false);

    // Cross-copy extractor error is recognized as 413 by copy 1's wrapFetch.
    const primaryGuard = createPolicyGuard(SIMPLE_POLICY);
    const wrapped = primaryGuard.wrapFetch(copy2Extract, async () => new Response('ok'));
    const res = await wrapped(
      new Request('https://example.com/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ before: {}, after: { owner: 'alice' }, input: { uid: 'alice' } }),
      }),
    );
    expect(res.status).toBe(413);

    // Symmetric direction: primary throws match copy 2 classes.
    const primaryCompileErr = captureThrown(() => firestoreRules('not valid rules'));
    expect(primaryCompileErr instanceof copy2Root.RulesCompileError).toBe(true);
    expect(primaryCompileErr instanceof copy2Root.RulesAssertionError).toBe(false);

    const primaryDenyRuleset = firestoreRules(DENY_RULES);
    const primaryAssertErr = captureThrown(() => assertCase(primaryDenyRuleset, failCase));
    expect(primaryAssertErr instanceof copy2Root.RulesAssertionError).toBe(true);
    expect(primaryAssertErr instanceof copy2Root.RulesUnsupportedError).toBe(false);

    const primaryAbstainRuleset = firestoreRules(ABSTAIN_RULES);
    const primaryUnsupportedErr = captureThrown(() => assertCase(primaryAbstainRuleset, abstainCase));
    expect(primaryUnsupportedErr instanceof copy2Root.RulesUnsupportedError).toBe(true);
    expect(primaryUnsupportedErr instanceof copy2Root.RulesAssertionError).toBe(false);

    const primarySyntaxErr = captureThrown(() => canonicalRtdbExpression('auth.uid = 1'));
    expect(primarySyntaxErr instanceof copy2Root.RtdbExpressionSyntaxError).toBe(true);

    const primaryDeniedErr = captureThrown(() => primaryGuard.assert({ before: {}, after: { owner: 'alice' }, input: { uid: 'bob' } }));
    expect(primaryDeniedErr instanceof copy2Policy.PolicyDeniedError).toBe(true);

    const primaryExtract = jsonBodyExtractor({ maxBodyBytes: 8 });
    let primaryTooLarge: unknown;
    try {
      await primaryExtract(
        new Request('https://example.com/update', {
          method: 'POST',
          body: JSON.stringify({ before: {}, after: { owner: 'alice' }, input: { uid: 'alice' } }),
        }),
      );
    } catch (err) {
      primaryTooLarge = err;
    }
    expect(primaryTooLarge instanceof copy2Policy.PolicyPayloadTooLargeError).toBe(true);
  });
});
