import { describe, expect, test } from 'bun:test';
import {
  compileBoundedModule,
  compilePolicy,
  createPolicyGuard,
  provePolicy,
} from '../../src/policy/index.js';
import {
  MAX_SOURCE_CHARS,
  measureSignificantSourceChars,
  parsePolicyIR,
} from '../../src/policy/ir.js';

const MULTI_EXPORT_MODULE = `
use extension bounded;

export function addOne(x) {
  return x is number ? x + 1 : 0;
}

export function doubleIt(x) {
  return x is number ? x * 2 : 0;
}

export function negateIt(x) {
  return x is number ? -x : 0;
}

export function needsRecord(state) {
  return state.nested.score + 1;
}
`;

const SCALAR_EQ_TRANSITION = `
transition Eliminate {
  require exact_timestamp {
    return after.eliminatedAt is number && after.eliminatedAt == input.now;
  }
  require exact_secret {
    return after.code == 'never-hit-secret-token-xyz-999999';
  }
}
`;

describe('provePolicy multi-export fuzzing, coverage diagnostics, and default budget', () => {
  test('fuzzes every exported function in a module round-robin and tracks per-export coverage', () => {
    const report = provePolicy(MULTI_EXPORT_MODULE, {
      fuzz: { cases: 24, seed: 42 },
    });
    expect(report.ok).toBe(true);
    expect(report.kind).toBe('module');
    expect(report.staticCheck.expressionLimit).toBe(1000000);
    expect(report.fuzz.casesRun).toBe(24);
    const cov = report.fuzz.coverage;
    expect(cov).toBeDefined();
    expect(cov!.fuzzedExports).toEqual(['addOne', 'doubleIt', 'negateIt', 'needsRecord']);
    expect(cov!.unfuzzedExports).toEqual([]);
    expect(cov!.byExport!.addOne!.cases).toBe(6);
    expect(cov!.byExport!.doubleIt!.cases).toBe(6);
    expect(cov!.byExport!.negateIt!.cases).toBe(6);
    expect(cov!.byExport!.needsRecord!.cases).toBe(6);
    // IR-guided fuzzing synthesizes { nested: { score } } on guided slots while
    // adversarial slots still exercise malformed scalars (evalError).
    expect(cov!.byExport!.needsRecord!.ok).toBeGreaterThan(0);
    expect(cov!.byExport!.needsRecord!.evalError).toBeGreaterThan(0);
    expect(cov!.byExport!.needsRecord!.ok + cov!.byExport!.needsRecord!.evalError).toBe(6);
    expect(cov!.okCount).toBeGreaterThan(0);
    expect(cov!.warnings).toEqual([]);
  });

  test('warns about unfuzzed exports when fuzz.cases is smaller than export count without breaking ok', () => {
    const report = provePolicy(MULTI_EXPORT_MODULE, {
      fuzz: { cases: 2, seed: 7 },
    });
    expect(report.ok).toBe(true);
    expect(report.fuzz.coverage!.fuzzedExports).toEqual(['addOne', 'doubleIt']);
    expect(report.fuzz.coverage!.unfuzzedExports).toEqual(['negateIt', 'needsRecord']);
    expect(report.fuzz.coverage!.warnings.some((w) => w.includes('Unfuzzed exports') && w.includes('max 2000'))).toBe(true);
  });

  test('warns when module fuzzing produces zero successful calls', () => {
    const src = `
      use extension bounded;
      export function alwaysErrors(s) { return (s is int ? 1 : 2) / 0; }
    `;
    const report = provePolicy(src, { fuzz: { cases: 8, seed: 1 } });
    expect(report.ok).toBe(true);
    expect(report.fuzz.coverage!.okCount).toBe(0);
    expect(report.fuzz.coverage!.evalErrorCount).toBe(8);
    expect(report.fuzz.coverage!.warnings.some((w) => w.includes('No fuzz calls returned a value'))).toBe(true);
  });

  test('inherits 1,000,000 expressionLimit for modules and 8,192 for transitions', () => {
    const heavyModule = `
      use extension bounded;
      export function sumMany(n) {
        let xs = range(100);
        return bounded.fold(xs, n, (a, i) => bounded.fold(xs, a, (b, j) => b + 1 + (i == j ? 0 : 0), 100), 100);
      }
    `;
    const modReport = provePolicy(heavyModule, {
      scenarios: [{ name: 'above-8192-ticks', args: [0], expectValue: 10000 }],
      fuzz: { enabled: false },
    });
    expect(modReport.ok).toBe(true);
    expect(modReport.staticCheck.expressionLimit).toBe(1000000);
    expect(modReport.fuzz.coverage).toBeUndefined();

    const tightReport = provePolicy(heavyModule, {
      expressionLimit: 8192,
      scenarios: [{ name: 'hits-8192-limit', args: [0], expectError: true }],
      fuzz: { enabled: false },
    });
    expect(tightReport.ok).toBe(true);
    expect(tightReport.staticCheck.expressionLimit).toBe(8192);

    const txReport = provePolicy(SCALAR_EQ_TRANSITION, { fuzz: { cases: 16, seed: 9 } });
    expect(txReport.ok).toBe(true);
    expect(txReport.staticCheck.expressionLimit).toBe(8192);
    expect(txReport.fuzz.coverage!.allowCount).toBeGreaterThan(0);

    const denyAllReport = provePolicy(
      `
      transition Blocked {
        require always_deny { return false; }
        require unreachable_step { return after.code == 'ok'; }
      }
      `,
      { fuzz: { cases: 16, seed: 9 } },
    );
    expect(denyAllReport.ok).toBe(true);
    expect(denyAllReport.staticCheck.expressionLimit).toBe(8192);
    expect(denyAllReport.fuzz.coverage!.allowCount).toBe(0);
    expect(denyAllReport.fuzz.coverage!.warnings.some((w) => w.includes('No fuzz transition cases returned ALLOW'))).toBe(true);
    expect(denyAllReport.fuzz.coverage!.unexercisedRequirements).toContain('unreachable_step');
    expect(denyAllReport.fuzz.coverage!.warnings.some((w) => w.includes('Unexercised requirements'))).toBe(true);
  });
});

describe('createPolicyGuard deny reason parity and kind-mismatch diagnostics', () => {
  test('matches deny reason verbatim between interpreter and standalone on scalar == failures', () => {
    const interpGuard = createPolicyGuard(SCALAR_EQ_TRANSITION, { engine: 'interpreter' });
    const standGuard = createPolicyGuard(SCALAR_EQ_TRANSITION, { engine: 'standalone' });
    const tx = {
      before: {},
      after: { eliminatedAt: 1700000004999, code: 'x' },
      input: { now: 1700000005000 },
    };
    const vInterp = interpGuard.check(tx);
    const vStand = standGuard.check(tx);
    expect(vInterp.ok).toBe(false);
    expect(vStand.ok).toBe(false);
    if (!vInterp.ok && !vStand.ok) {
      expect(vInterp.reason).toBe(vStand.reason);
      expect(vInterp.reason).toBe('Requirement failed: after.eliminatedAt is number && after.eliminatedAt == input.now');
    }
    // Direct compilePolicy().judge() retains detailed scalar == formatting.
    const direct = compilePolicy(SCALAR_EQ_TRANSITION).judge(tx);
    expect(direct.ok).toBe(false);
    if (!direct.ok) {
      expect(direct.reason).toBe('after.eliminatedAt was 1700000004999, expected 1700000005000');
    }
  });

  test('throws clear kind-mismatch errors for module and standalone function policies', () => {
    expect(() => createPolicyGuard(MULTI_EXPORT_MODULE)).toThrow(/requires a transition policy, received a module policy/);
    expect(() => createPolicyGuard('export function single(x) { return x + 1; }')).toThrow(
      /requires a transition policy, received a module policy/,
    );
    expect(() => createPolicyGuard('function single(x) { return x + 1; }')).toThrow(
      /requires a transition policy, received a function policy/,
    );
  });
});

describe('comment- and whitespace-aware policy source size cap', () => {
  test('measureSignificantSourceChars ignores comments and collapses whitespace outside strings', () => {
    const src = `
      // leading doc comment with lots of text
      export function greet() {
        /* block comment with // nested slashes and 'quotes' */
        return "keep   /* spaces */ // literal";
      }
    `;
    const compact = 'export function greet() { return "keep   /* spaces */ // literal"; }';
    expect(measureSignificantSourceChars(src)).toBe(compact.length);
  });

  test('accepts readable modules exceeding the old 32,768-char raw cap and transitions above 8,192 chars', () => {
    const fnChunks: string[] = ['use extension bounded;'];
    for (let i = 0; i < 860; i++) {
      fnChunks.push(`// helper comment ${i}\nfunction h${i}(x) { return x + ${i}; }`);
    }
    fnChunks.push('export function entry(x) { return h0(x) + h859(x); }');
    const bigModule = fnChunks.join('\n');
    expect(bigModule.length).toBeGreaterThan(49000);
    expect(bigModule.length).toBeLessThan(MAX_SOURCE_CHARS.module);
    const compiled = compileBoundedModule(bigModule);
    expect(compiled.exports).toEqual(['entry']);

    const reqChunks: string[] = ['transition BigTx {'];
    for (let i = 0; i < 160; i++) {
      reqChunks.push(`  // check ${i}\n  require r${i} { return after.v${i} is int && after.v${i} >= ${i}; }`);
    }
    reqChunks.push('}');
    const bigTx = reqChunks.join('\n');
    expect(bigTx.length).toBeGreaterThan(10000);
    expect(bigTx.length).toBeLessThan(MAX_SOURCE_CHARS.transition);
    const parsedTx = parsePolicyIR(bigTx, 'transition');
    expect(parsedTx.transition!.requirements.length).toBe(160);
  });

  test('ignores comments for significant count while enforcing explicit cap and hard raw ceiling', () => {
    const padded = '/* ' + 'c'.repeat(200) + ' */\n' + 'function f(x) { return x + 1; }';
    expect(padded.length).toBeGreaterThan(200);
    expect(() => parsePolicyIR(padded, 'function', { maxSourceChars: 80 })).not.toThrow();
    expect(() => parsePolicyIR(padded, 'function', { maxSourceChars: 20 })).toThrow(/exceeds 80 raw characters/);
    const tight = 'function f(x) { return x + 1 + 2 + 3 + 4 + 5; }';
    expect(() => parsePolicyIR(tight, 'function', { maxSourceChars: 20 })).toThrow(/exceeds 20 characters/);
    expect(() => parsePolicyIR('function f(x) { return x; }', 'function', { maxSourceChars: 0 })).toThrow(
      /Invalid maxSourceChars/,
    );
    expect(() =>
      parsePolicyIR(' '.repeat(MAX_SOURCE_CHARS.function * 4 + 1), 'function'),
    ).toThrow(/raw characters/);
  });
});
