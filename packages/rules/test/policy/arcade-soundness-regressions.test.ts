// Targeted regression tests for soundness bugs found during the 10-game Arcade policy rewrite:
// 1. RTDB `nullable: true` + scalar `type` (and `rtdbNumericPredicate` root) preserving `== null` / `!= null`.
// 2. Firestore & Storage top-level `||` / `?:` parenthesization when splicing `row.predicate` with `&&`,
//    plus `parenthesizedGroups` preservation in `expand-ir` and `emitFirestoreModule` top-level re-export.
// 3. `composeStorage()` permitting cross-service `firestore.get`/`firestore.exists` on `create` while
//    still rejecting interpolated `resource.*` on `create` and `request.resource.*` on `delete`/`write`.
import { describe, expect, test } from 'bun:test';
import {
  compileFunction,
  compilePolicy,
  compileProjections,
  compileStorageProjections,
  composeStorage,
  emitFirestoreModule,
  emitPureFunctionModule,
  emitStorageModule,
  lowerFirestore,
  lowerRtdbExpression,
  lowerStorage,
  type RtdbBindings,
  type StorageBindings,
} from '../../src/policy/index.js';
import { firestoreRules } from '../../src/api/firestore.js';
import { rtdbRules } from '../../src/api/rtdb.js';
import { storageRules } from '../../src/api/storage.js';
import { firestoreGrammar, firestoreSemantics } from '../../src/grammar/FirestoreParser.js';
import type { Expression } from '../../src/grammar/FirestoreAST.js';
import { parenthesizedGroups } from '../../src/grammar/paren-groups.js';
import { expandRequirementForTarget } from '../../src/policy/expand-ir.js';
import { parsePolicyIR } from '../../src/policy/ir.js';
import { checkPolicyIR } from '../../src/policy/check.js';

function parseExpr(source: string): Expression {
  const m = firestoreGrammar.match(source, 'Expr');
  if (m.failed()) throw new Error(m.message);
  return firestoreSemantics(m).toAST() as Expression;
}

function simRtdb(predicate: string, data: unknown, newData: unknown): 'ALLOW' | 'DENY' {
  const rules = rtdbRules({
    rules: {
      item: { '.write': predicate },
    },
  });
  const [c] = rules.simulate([
    { path: '/item', operation: 'write', expectation: 'ALLOW', data: data === null ? {} : { item: data }, newData },
  ]).cases;
  return c!.decision as 'ALLOW' | 'DENY';
}

describe('Arcade soundness regressions', () => {
  describe('ARC-GAP-03: RTDB nullable scalar bindings and typed-leaf null equality', () => {
    test('nullable: true paired with scalar type preserves == null, != null, and != scalar parity', () => {
      const bindings: RtdbBindings = {
        'before.t': { snapshot: 'data', path: 't', type: 'number', nullable: true },
        'after.t': { snapshot: 'newData', path: 't', type: 'number' },
      };
      const mono = lowerRtdbExpression(parseExpr('before.t == null || after.t > before.t'), bindings);
      expect(mono.problems).toEqual([]);
      expect(mono.predicate).toBeDefined();
      expect(simRtdb(mono.predicate!, {}, { t: 1 })).toBe('ALLOW');
      expect(simRtdb(mono.predicate!, { t: 5 }, { t: 6 })).toBe('ALLOW');
      expect(simRtdb(mono.predicate!, { t: 5 }, { t: 5 })).toBe('DENY');
      expect(simRtdb(mono.predicate!, { t: 'bad' }, { t: 6 })).toBe('DENY');

      // != null must check existence, not narrow to .isNumber()
      const nonNull = lowerRtdbExpression(parseExpr('before.t != null'), bindings);
      expect(nonNull.problems).toEqual([]);
      expect(simRtdb(nonNull.predicate!, {}, { t: 1 })).toBe('DENY');
      expect(simRtdb(nonNull.predicate!, { t: 5 }, { t: 1 })).toBe('ALLOW');
      expect(simRtdb(nonNull.predicate!, { t: 'str' }, { t: 1 })).toBe('ALLOW');

      // null != 5 is true in CEL/standalone policy semantics
      const neq = lowerRtdbExpression(parseExpr('before.t != 5'), bindings);
      expect(neq.problems).toEqual([]);
      expect(simRtdb(neq.predicate!, {}, { t: 1 })).toBe('ALLOW');
      expect(simRtdb(neq.predicate!, { t: 5 }, { t: 1 })).toBe('DENY');
      expect(simRtdb(neq.predicate!, { t: 7 }, { t: 1 })).toBe('ALLOW');

      // String and boolean nullable typed leaves behave identically
      const strBindings: RtdbBindings = {
        'input.owner': { snapshot: 'data', path: 'owner', type: 'string', nullable: true },
        'input.uid': 'auth.uid',
      };
      const claim = lowerRtdbExpression(parseExpr('input.owner == null || input.owner == "alice"'), strBindings);
      expect(claim.problems).toEqual([]);
      expect(simRtdb(claim.predicate!, {}, { ok: true })).toBe('ALLOW');
      expect(simRtdb(claim.predicate!, { owner: 'alice' }, { ok: true })).toBe('ALLOW');
      expect(simRtdb(claim.predicate!, { owner: 'bob' }, { ok: true })).toBe('DENY');

      const boolBindings: RtdbBindings = {
        'input.locked': { snapshot: 'data', path: 'locked', type: 'boolean', nullable: true },
      };
      const unlocked = lowerRtdbExpression(parseExpr('input.locked == null || input.locked == false'), boolBindings);
      expect(unlocked.problems).toEqual([]);
      expect(simRtdb(unlocked.predicate!, {}, { ok: true })).toBe('ALLOW');
      expect(simRtdb(unlocked.predicate!, { locked: false }, { ok: true })).toBe('ALLOW');
      expect(simRtdb(unlocked.predicate!, { locked: true }, { ok: true })).toBe('DENY');
    });

    test('rtdbNumericPredicate supports root before == null on initial write and keeps non-nullable child fail-closed', () => {
      const fn = compileFunction('function step(before, after) { return before == null || after > before; }');
      const pred = fn.rtdbNumericPredicate({ before: { snapshot: 'data' }, after: { snapshot: 'newData' } });
      expect(simRtdb(pred, null, 1)).toBe('ALLOW');
      expect(simRtdb(pred, 3, 4)).toBe('ALLOW');
      expect(simRtdb(pred, 3, 2)).toBe('DENY');

      // Non-nullable dotted typed binding fails closed instead of silently folding `== null` to `false`
      const nonNullableChild = lowerRtdbExpression(
        parseExpr('before.t == null'),
        { 'before.t': { snapshot: 'data', path: 't', type: 'number' } },
      );
      expect(nonNullableChild.predicate).toBeUndefined();
      expect(nonNullableChild.problems.join(';')).toContain('missing key from null');
    });
  });

  describe('ARC-GAP-27 & ARC-GAP-11a: Firestore/Storage top-level precedence, paren preservation, and exports', () => {
    test('lowerFirestore and lowerStorage parenthesize top-level || and ?: for safe && conjunction', () => {
      const pol = compilePolicy([
        'transition move {',
        '  require is_turn {',
        '    return before.turn == "host" && input.uid == before.host || before.turn == "guest" && input.uid == before.guest;',
        '  }',
        '  require next_ok {',
        '    return before.turn == "host" ? after.turn == "guest" : after.turn == "host";',
        '  }',
        '}',
      ].join('\n'));
      const rows = pol.firestore({
        'before.turn': 'resource.data.turn',
        'before.host': 'resource.data.host',
        'before.guest': 'resource.data.guest',
        'after.turn': 'request.resource.data.turn',
        'input.uid': 'request.auth.uid',
      }, 'complete');
      expect(rows[0]!.predicate!.startsWith('(') && rows[0]!.predicate!.endsWith(')')).toBe(true);
      expect(rows[1]!.predicate!.startsWith('(') && rows[1]!.predicate!.endsWith(')')).toBe(true);

      // Joining raw predicates directly with `&&` must keep precedence (host cannot write turn == 'host')
      const joined = `${rows[0]!.predicate} && ${rows[1]!.predicate}`;
      const fs = firestoreRules([
        "rules_version = '2';",
        'service cloud.firestore {',
        '  match /databases/{database}/documents {',
        '    match /m/{id} {',
        `      allow update: if ${joined};`,
        '    }',
        '  }',
        '}',
      ].join('\n'));
      const sim = fs.simulate([
        {
          description: 'host flips turn to guest',
          expectation: 'ALLOW',
          operation: 'update',
          path: '/databases/(default)/documents/m/1',
          auth: { uid: 'h' },
          before: { turn: 'host', host: 'h', guest: 'g' },
          after: { turn: 'guest', host: 'h', guest: 'g' },
        },
        {
          description: 'host keeps turn as host must be denied even with raw && join',
          expectation: 'DENY',
          operation: 'update',
          path: '/databases/(default)/documents/m/1',
          auth: { uid: 'h' },
          before: { turn: 'host', host: 'h', guest: 'g' },
          after: { turn: 'host', host: 'h', guest: 'g' },
        },
      ]);
      expect(sim.failed).toBe(0);

      // Top-level re-exports exist and avoid redundant double outer parentheses
      expect(typeof compileProjections).toBe('function');
      expect(typeof lowerFirestore).toBe('function');
      expect(typeof emitPureFunctionModule).toBe('function');
      const fsMod = emitFirestoreModule('moveCheck', rows);
      expect(fsMod).toContain('export function moveCheck()');
      expect(fsMod).not.toContain('((' + rows[0]!.predicate!.slice(1));

      // Storage top-level || and ?: also wrap cleanly
      const stProj = compileStorageProjections({ after: 'request.resource' });
      const stOr = lowerStorage(parseExpr('after.contentType == "text/plain" || after.contentType == "image/png"'), stProj);
      expect(stOr.predicate).toBe('(request.resource.contentType == "text/plain" || request.resource.contentType == "image/png")');
      const stTern = lowerStorage(parseExpr('after.contentType == "text/plain" ? after.size <= 100 : after.size <= 200'), stProj);
      expect(stTern.predicate!.startsWith('(') && stTern.predicate!.endsWith(')')).toBe(true);
      const stMod = emitStorageModule('stCheck', [
        { requirement: 'mime', predicate: stOr.predicate },
        { requirement: 'size', predicate: stTern.predicate },
      ]);
      expect(stMod).not.toContain("((" + stOr.predicate!.slice(1));
    });

    test('inlinePureExpr preserves parenthesizedGroups without mutating shared let bindings', () => {
      const src = [
        'transition t {',
        '  require r {',
        '    let x = ((after.a + 1));',
        '    return (x) == x && ((after.b)) == 2;',
        '  }',
        '}',
      ].join('\n');
      const checked = checkPolicyIR(parsePolicyIR(src, 'transition'));
      const req = checked.program.transition?.requirements[0] ?? null;
      expect(req).not.toBeNull();
      const exp = expandRequirementForTarget(req!, checked, new Map(), undefined);
      expect(exp.ok).toBe(true);
      const root = exp.expr!;
      expect(root.type).toBe('binaryOp');
      if (root.type === 'binaryOp' && root.left.type === 'binaryOp' && root.right.type === 'binaryOp') {
        // `(x)` carries 1 caller paren + 2 from `((after.a + 1))` = 3; bare `x` retains only 2 (not mutated to 3).
        expect(parenthesizedGroups(root.left.left)).toBe(3);
        expect(parenthesizedGroups(root.left.right)).toBe(2);
        expect(parenthesizedGroups(root.right.left)).toBe(2);
      }
    });
  });

  describe('ARC-GAP-11c: composeStorage cross-service firestore.get / firestore.exists on create', () => {
    const template = [
      "rules_version = '2';",
      'service firebase.storage {',
      '  match /b/{bucket}/o {',
      '    function uploadPolicy() { return false; }',
      '    match /sokoban/{uid}/{level}/{file} {',
      '      allow create: if request.auth != null && uploadPolicy();',
      '    }',
      '  }',
      '}',
    ].join('\n');

    test('allows firestore.get and firestore.exists on Storage create placements', () => {
      const expr = parseExpr('input.hasScore && after.size == input.score.moves && after.size <= 2000');
      const lower = (bindings: StorageBindings) => {
        const r = lowerStorage(expr, compileStorageProjections(bindings));
        return [{ requirement: 'scoreMatch', reason: r.problems.join('; ') || 'ok', predicate: r.predicate, origins: r.origins }];
      };
      const composed = composeStorage(
        {
          rules: template,
          slot: 'uploadPolicy',
          placements: [
            {
              path: '/b/{bucket}/o/sokoban/{uid}/{level}/{file}',
              operation: 'create',
              bindings: {
                after: 'request.resource',
                'input.hasScore': 'firestore.exists(/databases/(default)/documents/sokoban/$(level)/scores/$(uid))',
                'input.score': 'firestore.get(/databases/(default)/documents/sokoban/$(level)/scores/$(uid)).data',
              },
            },
          ],
        },
        ['scoreMatch'],
        lower,
      );
      expect(composed.placements[0]!.requirements[0]!.origins?.['input.score.moves']).toBe('firestore');
      expect(composed.placements[0]!.requirements[0]!.origins?.['input.hasScore']).toBe('firestore');
      expect(composed.rules).toContain('firestore.exists(/databases/(default)/documents/sokoban/$(level)/scores/$(uid))');
      expect(composed.rules).toContain('firestore.get(/databases/(default)/documents/sokoban/$(level)/scores/$(uid)).data.moves');
      // Sanity-check composed Storage rules parse cleanly via public storageRules().
      expect(() => storageRules(composed.rules, { bucket: 'demo.appspot.com' })).not.toThrow();
    });

    test('still rejects firestore.get interpolating resource on create and request.resource on delete or derive', () => {
      const expr = parseExpr('input.score.moves <= 2000');
      const lower = (bindings: StorageBindings) => {
        const r = lowerStorage(expr, compileStorageProjections(bindings));
        return [{ requirement: 'scoreMatch', reason: r.problems.join('; ') || 'ok', predicate: r.predicate, origins: r.origins }];
      };
      expect(() => composeStorage(
        {
          rules: template,
          slot: 'uploadPolicy',
          placements: [
            {
              path: '/b/{bucket}/o/sokoban/{uid}/{level}/{file}',
              operation: 'create',
              bindings: {
                'input.score': 'firestore.get(/databases/(default)/documents/sokoban/$(resource.name)).data',
              },
            },
          ],
        },
        ['scoreMatch'],
        lower,
      )).toThrow(/resource is unset/);

      const deleteTemplate = template.replace('allow create:', 'allow delete:');
      expect(() => composeStorage(
        {
          rules: deleteTemplate,
          slot: 'uploadPolicy',
          placements: [
            {
              path: '/b/{bucket}/o/sokoban/{uid}/{level}/{file}',
              operation: 'delete',
              bindings: {
                'input.score': 'firestore.get(/databases/(default)/documents/sokoban/$(request.resource.name)).data',
              },
            },
          ],
        },
        ['scoreMatch'],
        lower,
      )).toThrow(/request\.resource is unset/);

      // Derived-field projection rejects firestore.get paths referencing untrusted request.resource,
      // while accepting pure path-capture / auth-based firestore.get paths.
      const untrusted = lowerStorage(
        parseExpr('input.score.moves == 10'),
        compileStorageProjections({
          'input.score': 'firestore.get(/databases/(default)/documents/sokoban/$(request.resource.name)).data',
        }),
        true,
      );
      expect(untrusted.predicate).toBeUndefined();
      expect(untrusted.problems.join(';')).toContain('trusted Storage input');

      const trusted = lowerStorage(
        parseExpr('input.score.moves == 10'),
        compileStorageProjections({
          'input.score': 'firestore.get(/databases/(default)/documents/sokoban/$(request.auth.uid)).data',
        }),
        true,
      );
      expect(trusted.problems).toEqual([]);
      expect(trusted.predicate).toBeDefined();
    });
  });
});
