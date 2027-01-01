import { describe, expect, test } from 'bun:test';
import {
  checkPolicyIR,
  compileBoundedModule,
  compileFunction,
  compilePolicy,
  parsePolicyIR,
  provePolicy,
  type IRProgram,
} from '../../src/policy/index.js';

const SUPPORTED = 'Supported: map, flatMap, select, any, all, count, fold, append, concat.';
const FIND_HINT = 'use bounded.select to filter matches (or bounded.any to test for one).';

function captureError(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  throw new Error('Expected function to throw');
}

function locOfSubstring(source: string, needle: string, offsetInNeedle = 0): { line: number; col: number } {
  const idx = source.indexOf(needle);
  if (idx < 0) throw new Error(`Missing needle: ${needle}`);
  const target = idx + offsetInNeedle;
  let line = 1;
  let col = 1;
  for (let i = 0; i < target; i++) {
    if (source[i] === '\n') {
      line++;
      col = 1;
    } else if (source[i] !== '\r') {
      col++;
    }
  }
  return { line, col };
}

const UNKNOWN_CASES: ReadonlyArray<{
  op: string;
  call: (list: string) => string;
  suffix: string;
  isParseError: boolean;
}> = [
  {
    op: 'filter',
    call: (l) => `bounded.filter(${l}, x => x < 2, 8)`,
    suffix: 'Unknown bounded.filter operation; did you mean bounded.select?',
    isParseError: true,
  },
  {
    op: 'reduce',
    call: (l) => `bounded.reduce(${l}, 0, (a, x) => a + x, 8)`,
    suffix: 'Unknown bounded.reduce operation; did you mean bounded.fold?',
    isParseError: true,
  },
  {
    op: 'some',
    call: (l) => `bounded.some(${l}, x => x < 2, 8)`,
    suffix: 'Unknown bounded.some operation; did you mean bounded.any?',
    isParseError: true,
  },
  {
    op: 'every',
    call: (l) => `bounded.every(${l}, x => x < 2, 8)`,
    suffix: 'Unknown bounded.every operation; did you mean bounded.all?',
    isParseError: true,
  },
  {
    op: 'find',
    call: (l) => `bounded.find(${l}, x => x < 2, 8)`,
    suffix: `Unknown bounded.find operation; ${FIND_HINT}`,
    isParseError: true,
  },
  {
    op: 'sum',
    call: (l) => `bounded.sum(${l}, 8)`,
    suffix: `Unknown bounded.sum operation. ${SUPPORTED}`,
    isParseError: false,
  },
];

describe('bounded.* operation diagnostics', () => {
  test('reports exact op-name line and column across module, function, transition, and provePolicy', () => {
    for (const c of UNKNOWN_CASES) {
      const modSrc = `use extension bounded;\nexport function f(l) { return ${c.call('l')}; }`;
      const modLoc = locOfSubstring(modSrc, `bounded.${c.op}`, 'bounded.'.length);
      expect(modLoc).toEqual({ line: 2, col: 39 });
      const expectedMod = `Line 2, col 39: ${c.suffix}`;
      expect(captureError(() => compileBoundedModule(modSrc))).toBe(expectedMod);

      const modProof = provePolicy(modSrc);
      expect(modProof.ok).toBe(false);
      expect(modProof.staticCheck.ok).toBe(false);
      expect(modProof.staticCheck.error).toBe(expectedMod);

      const fnSrc = `use extension bounded;\nfunction f(l) { return ${c.call('l')}; }`;
      const fnLoc = locOfSubstring(fnSrc, `bounded.${c.op}`, 'bounded.'.length);
      expect(fnLoc).toEqual({ line: 2, col: 32 });
      const expectedFn = `Line 2, col 32: ${c.suffix}`;
      expect(captureError(() => compileFunction(fnSrc))).toBe(expectedFn);

      const fnProof = provePolicy(fnSrc, { kind: 'function' });
      expect(fnProof.staticCheck.ok).toBe(false);
      expect(fnProof.staticCheck.error).toBe(expectedFn);

      const trSrc = [
        'use extension bounded;',
        'transition CheckItems {',
        '  require ok {',
        `    return ${c.call('input.items')} == [];`,
        '  }',
        '}',
      ].join('\n');
      const trLoc = locOfSubstring(trSrc, `bounded.${c.op}`, 'bounded.'.length);
      expect(trLoc).toEqual({ line: 4, col: 20 });
      const expectedTr = c.isParseError
        ? `Line 4, col 20: ${c.suffix}`
        : `ok at 3:3: Line 4, col 20: ${c.suffix}`;
      expect(captureError(() => compilePolicy(trSrc))).toBe(expectedTr);

      const trProof = provePolicy(trSrc);
      expect(trProof.staticCheck.ok).toBe(false);
      expect(trProof.staticCheck.error).toBe(expectedTr);
    }
  });

  test('reports exact op-name position on multi-line, CRLF, spaced, and derive-block inputs', () => {
    const multiArrow = [
      'use extension bounded;',
      'function helper(x) { return x + 1; }',
      'export function f(l) {',
      '  let base = l;',
      '  return bounded. /* note */',
      '    filter(',
      '      base,',
      '      x => helper(x) < 2,',
      '      8',
      '    );',
      '}',
    ].join('\n');
    expect(captureError(() => compileBoundedModule(multiArrow))).toBe(
      'Line 6, col 5: Unknown bounded.filter operation; did you mean bounded.select?',
    );

    const multiNoArrow = [
      'use extension bounded;',
      'export function f(l) {',
      '  return bounded.',
      '      sum(l, 8);',
      '}',
    ].join('\n');
    expect(captureError(() => compileBoundedModule(multiNoArrow))).toBe(
      `Line 4, col 7: Unknown bounded.sum operation. ${SUPPORTED}`,
    );

    const crlf = 'use extension bounded;\r\nexport function f(l) {\r\n  return bounded.reduce(l, 0, (a, x) => a + x, 8);\r\n}';
    expect(captureError(() => compileBoundedModule(crlf))).toBe(
      'Line 3, col 18: Unknown bounded.reduce operation; did you mean bounded.fold?',
    );

    const deriveSrc = [
      'use extension bounded;',
      'use extension derive;',
      'transition T {',
      '  derive {',
      "    return {'total': bounded.sum(input.items, 8)};",
      '  }',
      '  require ok { return after.total == derived.total; }',
      '}',
    ].join('\n');
    const deriveLoc = locOfSubstring(deriveSrc, 'bounded.sum', 'bounded.'.length);
    expect(captureError(() => compilePolicy(deriveSrc))).toBe(
      `Line ${deriveLoc.line}, col ${deriveLoc.col}: Unknown bounded.sum operation. ${SUPPORTED}`,
    );

    const parenReceiver = 'use extension bounded;\nexport function f(l) { return (bounded).sum(l, 8); }';
    const parenLoc = locOfSubstring(parenReceiver, '.sum', 1);
    expect(captureError(() => compileBoundedModule(parenReceiver))).toBe(
      `Line ${parenLoc.line}, col ${parenLoc.col}: Unknown bounded.sum operation. ${SUPPORTED}`,
    );

    // Non-arrow call to an arrow-form alias still suggests the nearest op at its name.
    const filterNoArrow = 'use extension bounded;\nexport function f(l) { return bounded.filter(l, 8); }';
    expect(captureError(() => compileBoundedModule(filterNoArrow))).toBe(
      'Line 2, col 39: Unknown bounded.filter operation; did you mean bounded.select?',
    );

    // Arrow-form call to a non-arrow typo still suggests bounded.append at its name.
    const apendArrow = 'use extension bounded;\nexport function f(l) { return bounded.apend(l, x => x, 8); }';
    expect(captureError(() => compileBoundedModule(apendArrow))).toBe(
      'Line 2, col 39: Unknown bounded.apend operation; did you mean bounded.append?',
    );

    // Closing paren inside a comment or string inside the call does not end the call span.
    const innerParen = 'use extension bounded;\nexport function f(l) { return bounded.filter(l, /* ) */ ")", x => x < 2, 8); }';
    expect(captureError(() => compileBoundedModule(innerParen))).toBe(
      'Line 2, col 39: Unknown bounded.filter operation; did you mean bounded.select?',
    );

    // Trailing comma / failure directly on closing paren of an unknown op.
    const trailingComma = 'use extension bounded;\nexport function f(l) { return bounded.filter(l, ); }';
    expect(captureError(() => compileBoundedModule(trailingComma))).toBe(
      'Line 2, col 39: Unknown bounded.filter operation; did you mean bounded.select?',
    );

    // Unclosed unknown op call.
    const unclosed = 'use extension bounded;\nexport function f(l) { return bounded.filter(l, x => x < 2, 8; }';
    expect(captureError(() => compileBoundedModule(unclosed))).toBe(
      'Line 2, col 39: Unknown bounded.filter operation; did you mean bounded.select?',
    );
  });

  test('suggests close typos and casing fixes without misleading short-word or prototype matches', () => {
    const typos: ReadonlyArray<[string, string]> = [
      ['bounded.slect(l, x => x < 2, 8)', 'Unknown bounded.slect operation; did you mean bounded.select?'],
      ['bounded.flod(l, 0, (a, x) => a + x, 8)', 'Unknown bounded.flod operation; did you mean bounded.fold?'],
      ['bounded.apend(l, [1], 8)', 'Unknown bounded.apend operation; did you mean bounded.append?'],
      ['bounded.conact([l], 8)', 'Unknown bounded.conact operation; did you mean bounded.concat?'],
      ['bounded.Concat([l], 8)', 'Unknown bounded.Concat operation; did you mean bounded.concat?'],
      ['bounded.cuont(l, x => x < 2, 8)', 'Unknown bounded.cuont operation; did you mean bounded.count?'],
      ['bounded.flatmap(l, x => [x], 8)', 'Unknown bounded.flatmap operation; did you mean bounded.flatMap?'],
      ['bounded.flatMpa(l, x => [x], 8)', 'Unknown bounded.flatMpa operation; did you mean bounded.flatMap?'],
      ['bounded.Map(l, x => x, 8)', 'Unknown bounded.Map operation; did you mean bounded.map?'],
    ];
    for (const [call, expected] of typos) {
      const src = `use extension bounded;\nexport function f(l) { return ${call}; }`;
      expect(captureError(() => compileBoundedModule(src))).toBe(`Line 2, col 39: ${expected}`);
    }

    for (const op of ['max', 'and', 'call', 'reject', 'prepend', 'toString', 'constructor', '__proto__']) {
      const src = `use extension bounded;\nexport function f(l) { return bounded.${op}(l, 8); }`;
      expect(captureError(() => compileBoundedModule(src))).toBe(
        `Line 2, col 39: Unknown bounded.${op} operation. ${SUPPORTED}`,
      );
    }
  });

  test('preserves syntax error positions inside known bounded operations and handles nesting', () => {
    const mapErr = captureError(() =>
      compileBoundedModule('use extension bounded;\nexport function f(l) { return bounded.map(l, x => , 8); }'),
    );
    expect(mapErr).toMatch(/^Line 2, col 51:/);
    expect(mapErr).not.toContain('Unknown bounded.');

    const foldErr = captureError(() =>
      compileBoundedModule('use extension bounded;\nexport function f(l) { return bounded.fold(l, 0, (a, x) => , 8); }'),
    );
    expect(foldErr).toMatch(/^Line 2, col 60:/);
    expect(foldErr).not.toContain('Unknown bounded.');

    const selectSrc = 'use extension bounded;\nexport function f(l) { return bounded.select(l, x => x < 2, n); }';
    const selectLoc = locOfSubstring(selectSrc, ', n)', 2);
    const selectErr = captureError(() => compileBoundedModule(selectSrc));
    expect(selectErr).toMatch(new RegExp(`^Line ${selectLoc.line}, col ${selectLoc.col}:`));
    expect(selectErr).not.toContain('Unknown bounded.');

    const concatArrowErr = captureError(() =>
      compileBoundedModule('use extension bounded;\nexport function f(l) { return bounded.concat(l, x => x, 8); }'),
    );
    expect(concatArrowErr).not.toContain('Unknown bounded.');

    // Unknown op nested inside a known op reports the unknown op.
    const unknownInKnown =
      'use extension bounded;\nexport function f(xs) { return bounded.map(xs, l => bounded.filter(l, x => x < 2, 4), 8); }';
    const innerLoc = locOfSubstring(unknownInKnown, 'bounded.filter', 'bounded.'.length);
    expect(captureError(() => compileBoundedModule(unknownInKnown))).toBe(
      `Line ${innerLoc.line}, col ${innerLoc.col}: Unknown bounded.filter operation; did you mean bounded.select?`,
    );

    // Real syntax error in a known op nested inside an unknown op keeps the known op's position.
    const knownErrInUnknown =
      'use extension bounded;\nexport function f(l) { return bounded.filter(bounded.map(l, x => , 8), y => y < 2, 8); }';
    const commaLoc = locOfSubstring(knownErrInUnknown, '=> ,', 3);
    const nestedErr = captureError(() => compileBoundedModule(knownErrInUnknown));
    expect(nestedErr).toMatch(new RegExp(`^Line ${commaLoc.line}, col ${commaLoc.col}:`));
    expect(nestedErr).not.toContain('Unknown bounded.');

    // Innermost unknown op wins when the parse fails inside it.
    const unknownInUnknown =
      'use extension bounded;\nexport function f(l) { return bounded.sum(bounded.filter(l, x => x < 2, 8), 8); }';
    const filterLoc = locOfSubstring(unknownInUnknown, 'bounded.filter', 'bounded.'.length);
    expect(captureError(() => compileBoundedModule(unknownInUnknown))).toBe(
      `Line ${filterLoc.line}, col ${filterLoc.col}: Unknown bounded.filter operation; did you mean bounded.select?`,
    );
  });

  test('ignores bounded.filter( in comments, strings, identifiers, and member chains', () => {
    const nonCalls = [
      'use extension bounded;\n// bounded.filter(l, x => x < 2, 8\nexport function f(l) { return ; }',
      'use extension bounded;\n/* bounded.filter(l, x => x < 2, 8 */\nexport function f(l) { return ; }',
      'use extension bounded;\nexport function f(l) { /* bounded.filter(l, x => x < 2, 8',
      "use extension bounded;\nexport function f(l) { let s = 'bounded.filter(l, x =>'; return ; }",
      "use extension bounded;\nexport function f(l) { let s = 'it\\'s bounded.filter(l, x =>'; return ; }",
      'use extension bounded;\nexport function f(l) { let s = "bounded.filter(l, x =>"; return ; }',
      'use extension bounded;\nexport function f(l) { let s = "say \\"bounded.filter(l, x =>"; return ; }',
      'use extension bounded;\nexport function f(l) { return "bounded.filter(l, x =>',
      "use extension bounded;\nexport function f(l) { let b = b'bounded.filter(l, x =>'; return ; }",
      'use extension bounded;\nexport function f(mybounded, l) { return mybounded.filter(l, x => x < 2, 8); }',
      'use extension bounded;\nexport function f(_bounded, l) { return _bounded.filter(l, x => x < 2, 8); }',
      'use extension bounded;\nexport function f(bounded2, l) { return bounded2.filter(l, x => x < 2, 8); }',
      'use extension bounded;\nexport function f(l) { return 1bounded.filter(l, x => x < 2, 8); }',
      'use extension bounded;\nexport function f(obj, l) { return obj.bounded.filter(l, x => x < 2, 8); }',
      'use extension bounded;\nexport function f(obj, l) { return obj. /* c */ bounded.filter(l, x => x < 2, 8); }',
      'use extension bounded;\nexport function f(l) { return bounded.bounded.filter(l, x => x < 2, 8); }',
    ];
    for (const src of nonCalls) {
      const msg = captureError(() => compileBoundedModule(src));
      expect(msg).not.toContain('Unknown bounded.');
    }

    // Escaped backslash closes the string so a real bounded.filter( right after is still caught.
    const afterEscapedBackslash =
      "use extension bounded;\nexport function f(l) { let s = '\\\\'; return bounded.filter(l, x => x < 2, 8); }";
    const loc = locOfSubstring(afterEscapedBackslash, 'bounded.filter', 'bounded.'.length);
    expect(captureError(() => compileBoundedModule(afterEscapedBackslash))).toBe(
      `Line ${loc.line}, col ${loc.col}: Unknown bounded.filter operation; did you mean bounded.select?`,
    );
  });

  test('does not mask unrelated syntax errors before or after an unknown bounded call', () => {
    const earlier = 'use extension bounded;\nexport function f(l) { let x = ; return bounded.filter(l, x => x < 2, 8); }';
    const earlierLoc = locOfSubstring(earlier, '= ;', 2);
    const earlierErr = captureError(() => compileBoundedModule(earlier));
    expect(earlierErr).toMatch(new RegExp(`^Line ${earlierLoc.line}, col ${earlierLoc.col}:`));
    expect(earlierErr).not.toContain('Unknown bounded.');

    const missingReturn = 'use extension bounded;\nexport function f(l) { bounded.filter(l, x => x < 2, 8); }';
    const missingReturnErr = captureError(() => compileBoundedModule(missingReturn));
    expect(missingReturnErr).toMatch(/^Line 2, col 24:/);
    expect(missingReturnErr).not.toContain('Unknown bounded.');

    const laterKnownErr =
      'use extension bounded;\nexport function f(l) { let a = bounded.sum(l, 8); return bounded.map(l, x => , 8); }';
    const laterLoc = locOfSubstring(laterKnownErr, '=> ,', 3);
    const laterErr = captureError(() => compileBoundedModule(laterKnownErr));
    expect(laterErr).toMatch(new RegExp(`^Line ${laterLoc.line}, col ${laterLoc.col}:`));
    expect(laterErr).not.toContain('Unknown bounded.');

    const missingSemiAfterSum = 'use extension bounded;\nexport function f(l) { return bounded.sum(l, 8) }';
    const semiErr = captureError(() => compileBoundedModule(missingSemiAfterSum));
    expect(semiErr).not.toContain('Unknown bounded.');
  });

  test('respects lexical shadowing of bounded across parameters, lets, loops, and arrows', () => {
    expect(() => compileBoundedModule('use extension bounded;\nexport function f(bounded) { return bounded.size(); }')).not.toThrow();
    expect(() => compileBoundedModule('use extension bounded;\nexport function f(bounded) { return bounded.concat([1]); }')).not.toThrow();
    expect(captureError(() => compileBoundedModule('use extension bounded;\nexport function f(bounded) { return bounded.sum(8); }'))).toBe(
      'Unsupported method or invalid arity for .sum',
    );

    const shadowedParseErrors = [
      'use extension bounded;\nexport function f(bounded) { return bounded.removeAll([1], ); }',
      'use extension bounded;\nexport function f(a, bounded) { return bounded.filter(x => x < 2); }',
      'use extension bounded;\nexport function f(x) { let bounded = x; return bounded.removeAll([1], ); }',
      'use extension bounded;\nexport function f(xs) { return bounded.map(xs, bounded => [1, bounded.removeAll([2], )], 8); }',
      'use extension bounded;\nexport function f(xs) { return bounded.fold(xs, 0, (acc, bounded) => { return bounded.removeAll([1], ); }, 8); }',
      'use extension bounded;\nuse extension loops;\nexport function f(xs) { for (const bounded of bounded(xs, 4)) { if (bounded.removeAll([1], ) == []) return 1; } return 0; }',
    ];
    for (const src of shadowedParseErrors) {
      expect(captureError(() => compileBoundedModule(src))).not.toContain('Unknown bounded.');
    }

    // Shadowing does not apply inside `let bounded`'s own initializer or leak to sibling scopes.
    const inOwnInit =
      'use extension bounded;\nexport function f(l) { let bounded = bounded.filter(l, x => x < 2, 8); return bounded; }';
    const initLoc = locOfSubstring(inOwnInit, 'bounded.filter', 'bounded.'.length);
    expect(captureError(() => compileBoundedModule(inOwnInit))).toBe(
      `Line ${initLoc.line}, col ${initLoc.col}: Unknown bounded.filter operation; did you mean bounded.select?`,
    );

    const siblingFn = [
      'use extension bounded;',
      'function first(bounded) { return bounded.size(); }',
      'export function second(l) { return bounded.filter(l, x => x < 2, 8); }',
    ].join('\n');
    const siblingLoc = locOfSubstring(siblingFn, 'bounded.filter', 'bounded.'.length);
    expect(captureError(() => compileBoundedModule(siblingFn))).toBe(
      `Line ${siblingLoc.line}, col ${siblingLoc.col}: Unknown bounded.filter operation; did you mean bounded.select?`,
    );

    const siblingReq = [
      'use extension bounded;',
      'use extension methods;',
      'transition T {',
      '  require a { let bounded = input.xs; return bounded.size() > 0; }',
      '  require b { return bounded.filter(input.xs, x => x < 2, 8) == []; }',
      '}',
    ].join('\n');
    const reqLoc = locOfSubstring(siblingReq, 'bounded.filter', 'bounded.'.length);
    expect(captureError(() => compilePolicy(siblingReq))).toBe(
      `Line ${reqLoc.line}, col ${reqLoc.col}: Unknown bounded.filter operation; did you mean bounded.select?`,
    );

    const afterArrow =
      'use extension bounded;\nexport function f(xs) { let a = bounded.map(xs, bounded => bounded.size(), 8); return bounded.filter(a, x => x < 2, 8); }';
    const afterArrowLoc = locOfSubstring(afterArrow, 'bounded.filter', 'bounded.'.length);
    expect(captureError(() => compileBoundedModule(afterArrow))).toBe(
      `Line ${afterArrowLoc.line}, col ${afterArrowLoc.col}: Unknown bounded.filter operation; did you mean bounded.select?`,
    );
  });

  test('includes position on malformed known ops, preserves missing-extension checks, and handles cloned/synthetic IR', () => {
    expect(
      captureError(() => compileBoundedModule('use extension bounded;\nexport function f(l) { return bounded.append(l, [1]); }')),
    ).toBe('Line 2, col 39: Invalid bounded.append call or bound');
    expect(
      captureError(() => compileBoundedModule('use extension bounded;\nexport function f(l, n) { return bounded.append(l, [1], n); }')),
    ).toBe('Line 2, col 42: Invalid bounded.append call or bound');
    expect(
      captureError(() => compileBoundedModule('use extension bounded;\nexport function f(l) { return bounded.concat(l, [1], 8); }')),
    ).toBe('Line 2, col 39: Invalid bounded.concat call or bound');
    expect(
      captureError(() => compileBoundedModule('use extension bounded;\nexport function f(l) { return bounded.concat([l]); }')),
    ).toBe('Line 2, col 39: Invalid bounded.concat call or bound');
    expect(
      captureError(() => compileBoundedModule('use extension bounded;\nexport function f(l, n) { return bounded.concat([l], n); }')),
    ).toBe('Line 2, col 42: Invalid bounded.concat call or bound');
    expect(
      captureError(() => compileBoundedModule('use extension bounded;\nexport function f(l) { return bounded.map(l, 8); }')),
    ).toBe('Line 2, col 39: Invalid bounded.map call or bound');
    expect(
      captureError(() => compileFunction('use extension bounded;\nfunction f(l) { return bounded.append(l, [1]); }')),
    ).toBe('Line 2, col 32: Invalid bounded.append call or bound');
    expect(
      captureError(() =>
        compilePolicy('use extension bounded;\ntransition T {\n  require ok {\n    return bounded.append(input.items, [1]) == [];\n  }\n}'),
      ),
    ).toBe('ok at 3:3: Line 4, col 20: Invalid bounded.append call or bound');

    // Missing `use extension bounded;` checks remain unchanged.
    expect(captureError(() => compileBoundedModule('export function f(l) { return bounded.sum(l, 8); }'))).toBe(
      'Bounded module requires use extension bounded;',
    );
    expect(captureError(() => compileFunction('function f(l) { return bounded.append(l, [1], 8); }'))).toBe(
      'bounded.append requires use extension bounded;',
    );
    expect(captureError(() => compileFunction('function f(l) { return bounded.concat([l, [1]], 8); }'))).toBe(
      'bounded.concat requires use extension bounded;',
    );
    expect(captureError(() => compileFunction('function f(l) { return bounded.sum(l, 8); }'))).toBe(
      `Line 1, col 32: Unknown bounded.sum operation. ${SUPPORTED}`,
    );

    // Cloned IR falls back to expr.loc + 'bounded.'.length; synthetic IR without loc omits prefix.
    const cloned = structuredClone(
      parsePolicyIR('use extension bounded;\nexport function f(l) { return bounded.sum(l, 8); }', 'module'),
    );
    expect(captureError(() => checkPolicyIR(cloned))).toBe(`Line 2, col 39: Unknown bounded.sum operation. ${SUPPORTED}`);

    const synthetic: IRProgram = {
      kind: 'module',
      extensions: ['bounded'],
      functions: [
        {
          name: 'f',
          parameters: ['l'],
          exported: true,
          lets: [],
          body: {
            type: 'methodCall',
            object: { type: 'identifier', name: 'bounded' },
            method: 'sum',
            args: [{ type: 'identifier', name: 'l' }],
          },
        },
      ],
    };
    expect(captureError(() => checkPolicyIR(synthetic))).toBe(`Unknown bounded.sum operation. ${SUPPORTED}`);
  });
});
