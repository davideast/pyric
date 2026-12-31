import { describe, expect, test } from 'bun:test';
import type { Expression, FunctionDef } from '../../src/grammar/FirestoreAST.js';
import { classifyPlacementProblems } from '../../src/policy/diagnostics.js';
import { analyzeExpr } from '../../src/policy/emit-analyze.js';
import {
  compileBoundedModule,
  compileFunction,
  compilePolicy,
  compileProjections,
  compileStorageProjections,
  emitPureFunctionModule,
  emitRtdbFunctionPredicate,
  emitSharedRuntime,
  lowerFirestore,
  lowerRtdbExpression,
  lowerStorage,
  parsePolicyIR,
} from '../../src/policy/index.js';

function parseModuleExpr(exprSource: string): Expression {
  const src = `use extension bounded; export function f(before, after) { return ${exprSource}; }`;
  return parsePolicyIR(src, 'module').functions[0]!.body as Expression;
}

describe('with(record, updates) static checks and database-target lowering refusals', () => {
  test('enforces arity, duplicate keys, module shadowing, extension requirement, and static type info', () => {
    for (const bad of [
      'use extension bounded; export function f(a) { return with(); }',
      'use extension bounded; export function f(a) { return with(a); }',
      'use extension bounded; export function f(a) { return with(a, {}, {}); }',
    ]) {
      expect(() => compileBoundedModule(bad)).toThrow('Unknown function or invalid arity for with');
    }
    expect(() => compileBoundedModule("use extension bounded; export function f(a) { return with(a, { 'x': 1, 'x': 2 }); }"))
      .toThrow('Duplicate record key x');
    expect(() => compileBoundedModule('use extension bounded; function with(a, b) { return a; } export function f(a) { return a; }'))
      .toThrow('Duplicate function with');
    expect(() => compileBoundedModule('export function f(a) { return with(a, {}); }'))
      .toThrow('use extension bounded');

    expect(analyzeExpr(parseModuleExpr('with(before, after)'), new Map(), new Map())).toEqual({
      kind: 'map',
      mayFail: true,
    });

    const sharedRt = emitSharedRuntime();
    expect(sharedRt.exports).toContain('withRecord');
    expect(sharedRt.exports).not.toContain('with');
  });

  test('refuses with() in transition and function policies while keeping user-defined transition helpers', () => {
    const expected = /with\(\) is a standalone-only module helper and cannot be lowered to database rules/;
    expect(() => compilePolicy("transition t { require ok { return after == with(before, { 'a': 1 }); } }")).toThrow(expected);
    expect(() => compilePolicy(
      "use extension derive; transition t { derive { return { 'x': with(before, { 'a': 1 }) }; } require ok { return true; } }",
    )).toThrow(expected);
    expect(() => compilePolicy(
      "function h(x) { return with(x, { 'a': 1 }); } transition t { require ok { return h(before).a == 1; } }",
    )).toThrow(expected);
    expect(() => compileFunction("function f(x) { return with(x, { 'a': 1 }); }")).toThrow(expected);

    const userHelper = compilePolicy(
      'function with(x) { return x + 1; } transition t { require ok { return after.n == with(before.n); } }',
    );
    expect(userHelper.judge({ before: { n: 1 }, after: { n: 2 }, input: {} })).toEqual({ ok: true });
  });

  test('reports standalone-only with() on direct Firestore, Storage, and RTDB lowering APIs', () => {
    const expr = parseModuleExpr("with(before, { 'a': 1 }).a == after.a");
    const fsRes = lowerFirestore(expr, compileProjections({ before: 'resource.data', 'after.a': 'request.resource.data.a' }));
    expect(fsRes.predicate).toBeUndefined();
    expect(fsRes.problems).toContain('Unsupported Firestore expression: standalone-only with() cannot be lowered to Firestore rules');
    expect(classifyPlacementProblems(fsRes.problems, false, '')).toEqual([
      expect.objectContaining({ code: 'UNSUPPORTED_EXPRESSION' }),
    ]);

    const stRes = lowerStorage(expr, compileStorageProjections({ before: 'resource.metadata', 'after.a': 'request.resource.size' }));
    expect(stRes.predicate).toBeUndefined();
    expect(stRes.problems).toContain('Unsupported Storage expression: standalone-only with() cannot be lowered to Storage rules');
    expect(classifyPlacementProblems(stRes.problems, false, '')).toEqual([
      expect.objectContaining({ code: 'UNSUPPORTED_EXPRESSION' }),
    ]);

    for (const rtdbSrc of [
      "with(before, { 'a': 1 }) == after",
      "with(before, { 'a': 1 }).a == after.a",
      "'a' in with(before, { 'a': 1 })",
      "with(before, { 'a': 1 }) is map",
      "with(before, { 'a': 1 }).keys().hasAll(['a'])",
    ]) {
      const rtdbRes = lowerRtdbExpression(parseModuleExpr(rtdbSrc), { before: 'data', after: 'newData', 'after.a': 'newData' });
      expect(rtdbRes.predicate).toBeUndefined();
      expect(rtdbRes.problems).toContain('Unsupported RTDB expression: standalone-only with() cannot be lowered to RTDB rules');
      expect(classifyPlacementProblems(rtdbRes.problems, false, '')).toEqual([
        expect.objectContaining({ code: 'UNSUPPORTED_EXPRESSION' }),
      ]);
    }

    const fnBody: FunctionDef = {
      name: 'patch', parameters: ['before'], exported: true, lets: [],
      body: parseModuleExpr("with(before, { 'a': 1 })"),
    };
    const fnLet: FunctionDef = {
      name: 'patchLet', parameters: ['before'], exported: true,
      lets: [{ name: 'next', value: parseModuleExpr("with(before, { 'a': 1 })") }],
      body: { type: 'identifier', name: 'next' },
    };
    expect(() => emitPureFunctionModule(fnBody)).toThrow(/standalone-only with\(\) cannot be lowered to Firestore rules/);
    expect(() => emitPureFunctionModule(fnLet)).toThrow(/standalone-only with\(\) cannot be lowered to Firestore rules/);
    expect(() => emitRtdbFunctionPredicate(fnBody, { before: 'data' })).toThrow(
      /standalone-only with\(\) cannot be lowered to RTDB rules/,
    );

    const other = parseModuleExpr('other(before)');
    expect(lowerFirestore(other, new Map()).problems).toContain('Unsupported Firestore expression functionCall');
    expect(lowerStorage(other, new Map()).problems).toContain('Unsupported Storage expression functionCall');
    expect(lowerRtdbExpression(other, {}).problems).toContain('Unsupported RTDB expression: functionCall');
  });
});
