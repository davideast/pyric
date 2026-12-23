// Standalone zero-dependency ES module compiler built on the unified Policy IR.
// Emits portable JavaScript modules with Rules-v2-faithful values, static acyclicity,
// bounded iteration, prototype/accessor hardening, non-absorbable tick budgets,
// unboxed fast-path expression codegen, opt-in shared tree-shakeable runtime imports,
// hoisted trace metadata, and `.d.mts` stubs.
import { boundedRuntime, emitSharedRuntime, type SharedRuntimeResult } from './bounded-runtime.js';
import {
  checkPolicyIR,
  type CheckOptions,
  type CheckedFunction,
  type CheckedPolicyIR,
  type PolicyWarning,
} from './check.js';
import {
  analyzeExpr,
  summarizeFunctions,
  UNKNOWN_FALLIBLE,
  type ExprInfo,
} from './emit-analyze.js';
import {
  emitSharedRuntimeDeclarations,
  emitStandaloneDeclarations,
  type TraceMode,
} from './emit-declarations.js';
import {
  buildSourceLocHelpers,
  exprLoc,
  wrapLocTry,
  wrapLocVal,
  type DiagnosticsMode,
  type SourceLocState,
} from './emit-diagnostics.js';
import {
  buildSharedImport,
  emitExpr,
  emitTempDecl,
  useShared,
  type EmitState,
} from './emit-expr.js';
import { collectModuleShapes, emitShapeDecls, type ShapeRegistry } from './emit-shapes.js';
import { emitTransitionExports, type TransitionCostRef } from './emit-transition.js';
import { parsePolicyIR, type IRLetBinding } from './ir.js';

export {
  emitSharedRuntime,
  emitSharedRuntimeDeclarations,
  emitStandaloneDeclarations,
  type DiagnosticsMode,
  type SharedRuntimeResult,
  type TraceMode,
};

export interface StandaloneModuleOptions {
  /** Optional ESM specifier for a shared runtime emitted by `emitSharedRuntime()`. */
  runtimeImport?: string;
  /** Controls failure trace metadata verbosity in emitted transition modules (default: `'full'`). */
  traceMode?: TraceMode;
  /** Appends policy line and column to runtime errors when set to `'source'` (default: `'none'`). */
  diagnostics?: DiagnosticsMode;
}

export interface CompileBoundedModuleOptions extends CheckOptions, StandaloneModuleOptions {}

export interface StandaloneModuleResult {
  target: 'standalone';
  moduleSource: string;
  /** Matching strict TypeScript `.d.mts` declaration stub for `moduleSource`. */
  declarationSource: string;
  exports: string[];
  warnings: PolicyWarning[];
  runtimeImport?: string;
}

function reject(message: string): never {
  throw new Error(message);
}

function validateOptions(options?: StandaloneModuleOptions): {
  runtimeImport?: string;
  traceMode: TraceMode;
  diagnostics: DiagnosticsMode;
} {
  let runtimeImport: string | undefined;
  if (options?.runtimeImport !== undefined) {
    if (
      typeof options.runtimeImport !== 'string' ||
      options.runtimeImport.trim().length === 0 ||
      /[\x00-\x1f\x7f]/.test(options.runtimeImport)
    ) {
      reject('Invalid runtimeImport module specifier');
    }
    runtimeImport = options.runtimeImport;
  }
  const traceMode = options?.traceMode ?? 'full';
  if (traceMode !== 'full' && traceMode !== 'compact' && traceMode !== 'none') {
    reject('Invalid traceMode: expected "full", "compact", or "none"');
  }
  const diagnostics = options?.diagnostics ?? 'none';
  if (diagnostics !== 'none' && diagnostics !== 'source') {
    reject('Invalid diagnostics: expected "none" or "source"');
  }
  return { runtimeImport, traceMode, diagnostics };
}

function emitLets(
  lets: readonly IRLetBinding[],
  scope: Map<string, string>,
  types: Map<string, ExprInfo>,
  state: EmitState,
  mutableNames?: ReadonlySet<string>,
): string[] {
  const lines: string[] = [];
  for (const letBinding of lets) {
    const isMut = mutableNames?.has(letBinding.name) ?? false;
    const info = isMut
      ? UNKNOWN_FALLIBLE
      : analyzeExpr(letBinding.value, types, state.fnSummaries);
    const val = emitExpr(letBinding.value, scope, types, state);
    const v = 'v' + state.nextId++;
    scope.set(letBinding.name, v);
    types.set(letBinding.name, info);
    const decl = isMut ? 'let' : 'const';
    lines.push(state.shared ? `${decl} ${v}=${val};` : `  ${decl} ${v} = ${val};`);
  }
  return lines;
}

function emitFunction(
  checked: CheckedFunction,
  fnMap: ReadonlyMap<string, CheckedFunction>,
  fnSummaries: ReadonlyMap<string, ExprInfo>,
  shapes: ShapeRegistry,
  forceExport: boolean,
  budget: number,
  shared?: Set<string>,
  sourceLocs?: SourceLocState,
): { code: string[]; exportName?: string } {
  const { id, fn, loop } = checked;
  const scope = new Map<string, string>();
  const types = new Map<string, ExprInfo>();
  const state: EmitState = { fnMap, fnSummaries, nextId: 0, cost: 1, maxTemp: 0, shared, shapes, sourceLocs };
  const args = fn.parameters.map((param) => {
    const v = 'v' + state.nextId++;
    scope.set(param, v);
    types.set(param, UNKNOWN_FALLIBLE);
    return v;
  });
  const mutable = new Set<string>();
  if (loop && loop.step.kind === 'update') mutable.add(loop.step.target);

  const body = emitLets(fn.lets, scope, types, state, mutable);
  if (loop) {
    const itemsVar = 'v' + state.nextId++;
    const itemVar = 'v' + state.nextId++;
    const idxVar = 'v' + state.nextId++;
    const loopInput = emitExpr(loop.input, scope, types, state);
    const rawLoopList = shared
      ? `${useShared(shared, 'loopList')}(${loopInput}, ${loop.limit})`
      : `$.loopList(${loopInput}, ${loop.limit})`;
    const loopListExpr = sourceLocs
      ? wrapLocTry(rawLoopList, exprLoc(loop.collection) ?? fn.loop?.loc, sourceLocs)
      : rawLoopList;
    const listExpr = shared
      ? `${useShared(shared, 'read')}(${loopListExpr})`
      : `$.read(${loopListExpr})`;
    body.push(`  const ${itemsVar} = ${listExpr};`);
    const innerScope = new Map(scope).set(loop.item, itemVar);
    const innerTypes = new Map(types).set(loop.item, UNKNOWN_FALLIBLE);
    body.push(`  for (let ${idxVar} = 0; ${idxVar} < ${itemsVar}.length; ${idxVar}++) {`);
    body.push(shared ? `    ${useShared(shared, 'tick')}($);` : '    $.tick();');
    body.push(`    const ${itemVar} = ${itemsVar}[${idxVar}];`);
    if (loop.step.kind === 'guards') {
      for (const guard of loop.step.guards) {
        const condInfo = analyzeExpr(guard.condition, innerTypes, fnSummaries);
        const cond = emitExpr(guard.condition, innerScope, innerTypes, state);
        const res = emitExpr(guard.result, innerScope, innerTypes, state);
        let condCheck: string;
        if (!condInfo.mayFail && condInfo.kind === 'bool') {
          condCheck = cond;
        } else {
          const rawCond = shared ? `${useShared(shared, 'fCb')}(${cond})` : `fCb(${cond})`;
          const checkedCond = sourceLocs ? wrapLocVal(rawCond, exprLoc(guard.condition), sourceLocs) : rawCond;
          condCheck = shared ? `${useShared(shared, 'read')}(${checkedCond})` : `$.read(${checkedCond})`;
        }
        body.push(`    if (${condCheck}) return ${res};`);
      }
    } else {
      const targetVar = scope.get(loop.step.target)!;
      const valCode = emitExpr(loop.step.value, innerScope, innerTypes, state);
      const readVal = shared ? `${useShared(shared, 'read')}(${valCode})` : `$.read(${valCode})`;
      body.push(`    ${targetVar} = ${readVal};`);
    }
    body.push('  }');
  }
  body.push((shared ? 'return ' : '  return ') + emitExpr(fn.body, scope, types, state) + ';');
  const tempDecl = emitTempDecl(state.maxTemp, shared ? '' : '  ');
  if (tempDecl) body.unshift(tempDecl);
  body.unshift(shared ? `${useShared(shared, 'tick')}($,${state.cost});` : `  $.tick(${state.cost});`);

  const lines: string[] = [];
  const fnBody = loop
    ? `  try {\n${body.join('\n')}\n  } catch (e) {\n    if (e instanceof ${shared ? useShared(shared, 'RuleError') : 'RuleError'}) return e;\n    throw e;\n  }`
    : body.join('\n');
  const paramSep = shared ? ',' : ', ';
  const fnHead = shared
    ? `function p${id}($${args.map((a) => paramSep + a).join('')}){`
    : `// ${fn.name}\nfunction p${id}($${args.map((a) => paramSep + a).join('')}) {`;
  lines.push(`${fnHead}\n${fnBody}\n}`);
  const shouldExport = forceExport || fn.exported;
  if (shouldExport) {
    if (shared) {
      const mk = useShared(shared, 'createBudget');
      const exp = useShared(shared, 'exportVal');
      const rd = useShared(shared, 'read');
      const dt = useShared(shared, 'data');
      const budgetArgs = shapes.size > 0 ? `${budget},_sp` : `${budget}`;
      lines.push(
        `function entry${id}(...args) { if(args.length !== ${args.length}) throw new Error("Invalid argument count"); const $ = ${mk}(${budgetArgs}); return ${exp}($, ${rd}(p${id}($, ...args.map(v => ${dt}($, v))))); }\nexport { entry${id} as ${fn.name} };`,
      );
    } else {
      lines.push(
        `function entry${id}(...args) { if(args.length !== ${args.length}) throw new Error("Invalid argument count"); const $ = runtime(${budget}); return $.exportVal($.read(p${id}($, ...args.map(v => $.data(v))))); }\nexport { entry${id} as ${fn.name} };`,
      );
    }
    return { code: lines, exportName: fn.name };
  }
  return { code: lines };
}

/** Emit a standalone (or shared-runtime-importing) ES module and `.d.mts` stub from a checked Policy IR. */
export function emitStandaloneModule(
  checked: CheckedPolicyIR,
  options?: StandaloneModuleOptions,
): StandaloneModuleResult {
  const { runtimeImport, traceMode, diagnostics } = validateOptions(options);
  const shared = runtimeImport !== undefined ? new Set<string>() : undefined;
  const sourceLocs: SourceLocState | undefined =
    diagnostics === 'source' ? { usedVal: false, usedTry: false } : undefined;
  const bodyBlocks: string[] = [];
  const exports: string[] = [];
  const forceExport = checked.program.kind === 'function';
  const budget = checked.expressionLimit;
  const fnSummaries = summarizeFunctions(checked.functions);
  const shapes = collectModuleShapes(checked);
  if (shapes.size > 0) {
    const expRef = shared ? useShared(shared, 'fExp') : '_exp';
    const mkSpRef = shared ? useShared(shared, 'fMkSp') : '_mkSp';
    const regSpRef = shared ? useShared(shared, 'fRegSp') : '_regSp';
    bodyBlocks.push(emitShapeDecls(shapes, expRef, mkSpRef, regSpRef, shared !== undefined).join('\n'));
  }

  for (const fn of checked.functions.values()) {
    const emitted = emitFunction(fn, checked.functions, fnSummaries, shapes, forceExport, budget, shared, sourceLocs);
    bodyBlocks.push(...emitted.code);
    if (emitted.exportName) exports.push(emitted.exportName);
  }
  if (checked.program.transition) {
    const typeMaps = new WeakMap<TransitionCostRef, Map<string, ExprInfo>>();
    const getTypes = (ref: TransitionCostRef, scope: ReadonlyMap<string, string>) => {
      let map = typeMaps.get(ref);
      if (!map) {
        map = new Map<string, ExprInfo>();
        for (const k of scope.keys()) map.set(k, UNKNOWN_FALLIBLE);
        typeMaps.set(ref, map);
      }
      return map;
    };
    const makeState = (ref: TransitionCostRef): EmitState => ({
      fnMap: checked.functions,
      fnSummaries,
      nextId: ref.nextId,
      cost: ref.cost,
      maxTemp: ref.maxTemp,
      shared,
      shapes,
      sourceLocs,
    });
    const syncRef = (ref: TransitionCostRef, st: EmitState) => {
      ref.nextId = st.nextId;
      ref.cost = st.cost;
      ref.maxTemp = st.maxTemp;
    };
    const emitted = emitTransitionExports(
      checked,
      {
        emitExpr(expr, scope, costRef) {
          const st = makeState(costRef);
          const out = emitExpr(expr, scope, getTypes(costRef, scope), st);
          syncRef(costRef, st);
          return out;
        },
        emitLets(lets, scope, costRef) {
          const st = makeState(costRef);
          const out = emitLets(lets, scope, getTypes(costRef, scope), st);
          syncRef(costRef, st);
          return out;
        },
        emitTempDecl: (costRef, indent) => emitTempDecl(costRef.maxTemp, indent),
        createRuntime: (b) =>
          shared
            ? `${useShared(shared, 'createBudget')}(${shapes.size > 0 ? `${b},_sp` : `${b}`})`
            : `runtime(${b})`,
        tick: (amount) => (shared ? `${useShared(shared, 'tick')}($, ${amount})` : `$.tick(${amount})`),
        used: () => (shared ? `${useShared(shared, 'used')}($)` : '$.used()'),
        data: (expr) => (shared ? `${useShared(shared, 'data')}($, ${expr})` : `$.data(${expr})`),
        read: (expr) => (shared ? `${useShared(shared, 'read')}(${expr})` : `$.read(${expr})`),
        exportVal: (expr) => (shared ? `${useShared(shared, 'exportVal')}($, ${expr})` : `$.exportVal(${expr})`),
        ruleError: () => (shared ? useShared(shared, 'RuleError') : 'RuleError'),
        limitError: () => (shared ? useShared(shared, 'ResourceLimitError') : 'ResourceLimitError'),
        valTag: () => (shared ? useShared(shared, 'valTag') : 'valTag'),
      },
      traceMode,
    );
    bodyBlocks.push(...emitted.code);
    exports.push(...emitted.exports);
  }

  if (sourceLocs && (sourceLocs.usedVal || sourceLocs.usedTry)) {
    const ruleErrRef = shared ? useShared(shared, 'RuleError') : 'RuleError';
    const limitErrRef = sourceLocs.usedTry
      ? shared
        ? useShared(shared, 'ResourceLimitError')
        : 'ResourceLimitError'
      : undefined;
    bodyBlocks.unshift(buildSourceLocHelpers(ruleErrRef, limitErrRef, sourceLocs)!);
  }

  const preamble = shared ? buildSharedImport(runtimeImport!, shared) : boundedRuntime;
  const code = preamble ? [preamble, ...bodyBlocks] : bodyBlocks;
  const declarationSource = emitStandaloneDeclarations(checked, { traceMode });
  return {
    target: 'standalone',
    moduleSource: code.join('\n\n') + '\n',
    declarationSource,
    exports,
    warnings: [...checked.warnings],
    ...(runtimeImport !== undefined ? { runtimeImport } : {}),
  };
}

/** Compile a `use extension bounded;` policy module into a standalone ES module and `.d.mts` stub. */
export function compileBoundedModule(
  source: string,
  options?: CompileBoundedModuleOptions,
): StandaloneModuleResult {
  const ir = parsePolicyIR(source, 'module');
  const checked = checkPolicyIR(ir, options);
  return emitStandaloneModule(checked, options);
}
