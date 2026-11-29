// Standalone zero-dependency ES module compiler built on the unified Policy IR.
// Emits portable JavaScript modules with Rules-v2-faithful values, static acyclicity,
// bounded iteration, prototype/accessor hardening, non-absorbable tick budgets,
// opt-in shared tree-shakeable runtime imports, hoisted trace metadata, and `.d.mts` stubs.
import { isNegatedLiteral } from '../grammar/compile-limits.js';
import { boundedRuntime, emitSharedRuntime, type SharedRuntimeResult } from './bounded-runtime.js';
import {
  checkPolicyIR,
  RULES_CONVERSION_ARITIES,
  RULES_NAMESPACE_METHODS,
  STANDALONE_HELPER_ARITIES,
  type CheckOptions,
  type CheckedFunction,
  type CheckedPolicyIR,
} from './check.js';
import {
  emitSharedRuntimeDeclarations,
  emitStandaloneDeclarations,
  type TraceMode,
} from './emit-declarations.js';
import { emitTransitionExports } from './emit-transition.js';
import { isPureRulesExpr, parsePolicyIR, type IRExpr, type IRLetBinding } from './ir.js';

export {
  emitSharedRuntime,
  emitSharedRuntimeDeclarations,
  emitStandaloneDeclarations,
  type SharedRuntimeResult,
  type TraceMode,
};

export interface StandaloneModuleOptions {
  /** Optional ESM specifier for a shared runtime emitted by `emitSharedRuntime()`. */
  runtimeImport?: string;
  /** Controls failure trace metadata verbosity in emitted transition modules (default: `'full'`). */
  traceMode?: TraceMode;
}

export interface CompileBoundedModuleOptions extends CheckOptions, StandaloneModuleOptions {}

export interface StandaloneModuleResult {
  target: 'standalone';
  moduleSource: string;
  /** Matching strict TypeScript `.d.mts` declaration stub for `moduleSource`. */
  declarationSource: string;
  exports: string[];
  runtimeImport?: string;
}

const SHARED_ALIASES: Readonly<Record<string, string>> = {
  createBudget: '_rb', used: '_ru', tick: '_rt', read: '_rr', data: '_rd', exportVal: '_rx',
  RuleError: '_rre', ResourceLimitError: '_rrl', FloatVal: '_rfl', valTag: '_rvt',
  logical: '_rl', binary: '_rbi', neg: '_rn', not: '_rnt', choose: '_rc',
  makeList: '_rml', makeRecord: '_rmr', bool: '_rbo', member: '_rm',
  index: '_ri', indexAt: '_ria', slice: '_rsl', inOp: '_rin', isOp: '_ris',
  method: '_rmt', ns: '_rns', conv: '_rcv', flt: '_rf', bytes: '_rby',
  size: '_rsz', replaceAt: '_rra', range: '_rrg', locate: '_rlc', sorted: '_rso',
  chain: '_rch', omit: '_rom', eq: '_req', traverse: '_rtv', fold: '_rfo',
  append: '_rap', loopList: '_rll', kind: '_rk', fail: '_rfa', abs: '_rab', sign: '_rsg',
  nsMath: '_rnm', nsTimestamp: '_rntm', nsDuration: '_rnd',
  methodSize: '_rms', mapGet: '_rmg', mapKeys: '_rmk', mapValues: '_rmv',
  mapDiff: '_rmd', mapDiffMethod: '_rmdm', bytesMethod: '_rbm', temporalMethod: '_rtm',
  strMethod: '_rsm', strMatches: '_rsmh', strSplit: '_rssp', strReplace: '_rsrp',
  listToSet: '_rlts', listMethod: '_rlm', collHas: '_rchs', setOp: '_rsop',
};

const STATEFUL_HELPERS = new Set([
  'replaceAt', 'range', 'locate', 'sorted', 'chain', 'omit',
]);
const STR_ZERO_ARG_METHODS = new Set(['lower', 'upper', 'trim', 'toUtf8']);
const BYTES_ZERO_ARG_METHODS = new Set(['toBase64', 'toHexString']);
const MAP_DIFF_METHODS = new Set([
  'addedKeys', 'removedKeys', 'changedKeys', 'affectedKeys', 'unchangedKeys',
]);
const TEMPORAL_METHODS = new Set([
  'seconds', 'nanos', 'toMillis', 'year', 'month', 'day', 'hours', 'minutes',
  'dayOfWeek', 'dayOfYear', 'date', 'time',
]);
const LIST_ONE_ARG_METHODS = new Set(['concat', 'join', 'removeAll']);
const COLL_HAS_METHODS = new Set(['hasAll', 'hasAny', 'hasOnly']);
const SET_OP_METHODS = new Set(['union', 'difference', 'intersection']);

function reject(message: string): never {
  throw new Error(message);
}

function validateOptions(options?: StandaloneModuleOptions): {
  runtimeImport?: string;
  traceMode: TraceMode;
} {
  let runtimeImport: string | undefined;
  if (options?.runtimeImport !== undefined) {
    if (
      typeof options.runtimeImport !== 'string' ||
      options.runtimeImport.trim().length === 0 ||
      /[\0\r\n]/.test(options.runtimeImport)
    ) {
      reject('Invalid runtimeImport module specifier');
    }
    runtimeImport = options.runtimeImport;
  }
  const traceMode = options?.traceMode ?? 'full';
  if (traceMode !== 'full' && traceMode !== 'compact' && traceMode !== 'none') {
    reject('Invalid traceMode: expected "full", "compact", or "none"');
  }
  return { runtimeImport, traceMode };
}

interface EmitState {
  fnMap: ReadonlyMap<string, CheckedFunction>;
  nextId: number;
  cost: number;
  shared?: Set<string>;
}

function use(shared: Set<string>, name: string): string {
  shared.add(name);
  return SHARED_ALIASES[name] ?? reject('Unknown shared runtime export ' + name);
}

function emitLiteral(expr: Extract<IRExpr, { type: 'literal' }>, shared?: Set<string>): string {
  if (expr.value instanceof Uint8Array) {
    const arr = `[${Array.from(expr.value).join(',')}]`;
    return shared ? `${use(shared, 'bytes')}(${arr})` : `$.bytes(${arr})`;
  }
  if (typeof expr.value === 'number') {
    if (expr.raw.includes('.') || !/^\d+$/.test(expr.raw)) {
      const num = Object.is(expr.value, -0) ? '-0' : JSON.stringify(expr.value);
      return shared ? `${use(shared, 'flt')}(${num})` : `$.flt(${num})`;
    }
    return `${expr.raw}n`;
  }
  return JSON.stringify(expr.value);
}

function emitSharedNamespace(
  shared: Set<string>,
  space: string,
  method: string,
  argCodes: string[],
): string {
  const joined = argCodes.map((a) => `,${a}`).join('');
  if (space === 'math') return `${use(shared, 'nsMath')}(${JSON.stringify(method)}${joined})`;
  if (space === 'timestamp') return `${use(shared, 'nsTimestamp')}(${JSON.stringify(method)}${joined})`;
  if (space === 'duration') return `${use(shared, 'nsDuration')}(${JSON.stringify(method)}${joined})`;
  return `${use(shared, 'ns')}(${JSON.stringify(space)},${JSON.stringify(method)}${joined})`;
}

function emitSharedMethod(
  shared: Set<string>,
  objCode: string,
  name: string,
  args: string[],
): string {
  const n = args.length;
  if (n === 0) {
    if (name === 'size') return `${use(shared, 'methodSize')}(${objCode})`;
    if (name === 'keys') return `${use(shared, 'mapKeys')}($,${objCode})`;
    if (name === 'values') return `${use(shared, 'mapValues')}($,${objCode})`;
    if (name === 'toSet') return `${use(shared, 'listToSet')}($,${objCode})`;
    if (STR_ZERO_ARG_METHODS.has(name)) return `${use(shared, 'strMethod')}(${objCode},${JSON.stringify(name)})`;
    if (BYTES_ZERO_ARG_METHODS.has(name)) return `${use(shared, 'bytesMethod')}(${objCode},${JSON.stringify(name)})`;
    if (MAP_DIFF_METHODS.has(name)) return `${use(shared, 'mapDiffMethod')}($,${objCode},${JSON.stringify(name)})`;
    if (TEMPORAL_METHODS.has(name)) return `${use(shared, 'temporalMethod')}(${objCode},${JSON.stringify(name)})`;
  } else if (n === 1) {
    const a0 = args[0]!;
    if (name === 'matches') return `${use(shared, 'strMatches')}($,${objCode},${a0})`;
    if (name === 'split') return `${use(shared, 'strSplit')}($,${objCode},${a0})`;
    if (name === 'diff') return `${use(shared, 'mapDiff')}(${objCode},${a0})`;
    if (LIST_ONE_ARG_METHODS.has(name)) return `${use(shared, 'listMethod')}($,${objCode},${JSON.stringify(name)},${a0})`;
    if (COLL_HAS_METHODS.has(name)) return `${use(shared, 'collHas')}($,${objCode},${JSON.stringify(name)},${a0})`;
    if (SET_OP_METHODS.has(name)) return `${use(shared, 'setOp')}($,${objCode},${JSON.stringify(name)},${a0})`;
  } else if (n === 2) {
    if (name === 'get') return `${use(shared, 'mapGet')}(${objCode},${args[0]!},${args[1]!})`;
    if (name === 'replace') return `${use(shared, 'strReplace')}($,${objCode},${args[0]!},${args[1]!})`;
  }
  const rest = args.map((a) => `,${a}`).join('');
  return `${use(shared, 'method')}($,${objCode},${JSON.stringify(name)}${rest})`;
}

function emitExpr(e: IRExpr, bindings: ReadonlyMap<string, string>, state: EmitState): string {
  state.cost++;
  const child = (v: IRExpr, scope = bindings) => emitExpr(v, scope, state);
  const sh = state.shared;

  switch (e.type) {
    case 'literal':
      return emitLiteral(e, sh);
    case 'identifier':
      return bindings.get(e.name) ?? reject('Undeclared binding ' + e.name);
    case 'memberAccess':
      return sh
        ? `${use(sh, 'member')}(${child(e.object)},${JSON.stringify(e.property)})`
        : `$.member(${child(e.object)},${JSON.stringify(e.property)})`;
    case 'bracketAccess':
      return sh
        ? `${use(sh, 'indexAt')}(${child(e.index)},${child(e.object)})`
        : `$.indexAt(${child(e.index)},${child(e.object)})`;
    case 'sliceAccess':
      return sh
        ? `${use(sh, 'slice')}($,${child(e.object)},${child(e.start)},${child(e.end)})`
        : `$.slice(${child(e.object)},${child(e.start)},${child(e.end)})`;
    case 'listLiteral': {
      const items = e.elements.map((el) => child(el)).join(sh ? ',' : ', ');
      return sh ? `${use(sh, 'makeList')}([${items}])` : `$.makeList([${items}])`;
    }
    case 'mapLiteral': {
      const pairs = e.entries.map(({ key, value }) => {
        const kExpr =
          key.type === 'identifier'
            ? JSON.stringify(key.name)
            : key.type === 'literal' && typeof key.value === 'string'
              ? JSON.stringify(key.value)
              : child(key);
        return `[${kExpr},${child(value)}]`;
      });
      return sh
        ? `${use(sh, 'makeRecord')}([${pairs.join(',')}])`
        : `$.makeRecord([${pairs.join(', ')}])`;
    }
    case 'unaryOp': {
      if (e.op === '!') {
        return sh ? `${use(sh, 'not')}(${child(e.operand)})` : `$.not(${child(e.operand)})`;
      }
      if (
        e.op === '-' &&
        e.operand.type === 'literal' &&
        typeof e.operand.value === 'number' &&
        /^\d+$/.test(e.operand.raw) &&
        isPureRulesExpr(e) &&
        isNegatedLiteral(e, true)
      ) {
        return `(-${e.operand.raw}n)`;
      }
      return sh ? `${use(sh, 'neg')}(${child(e.operand)})` : `$.neg(${child(e.operand)})`;
    }
    case 'binaryOp': {
      const a = child(e.left);
      const b = child(e.right);
      if (e.op === '&&' || e.op === '||') {
        return sh
          ? `${use(sh, 'logical')}(${e.op === '||'},()=>${a},()=>${b})`
          : `$.logical(${e.op === '||'},() => ${a},() => ${b})`;
      }
      return sh
        ? `${use(sh, 'binary')}($,${JSON.stringify(e.op)},${a},${b})`
        : `$.binary(${JSON.stringify(e.op)},${a},${b})`;
    }
    case 'inExpr':
      return sh
        ? `${use(sh, 'inOp')}($,${child(e.collection)},${child(e.element)})`
        : `$.inOp(${child(e.collection)},${child(e.element)})`;
    case 'isExpr':
      return sh
        ? `${use(sh, 'isOp')}(${child(e.value)},${JSON.stringify(e.typeName)})`
        : `$.isOp(${child(e.value)},${JSON.stringify(e.typeName)})`;
    case 'ternary':
      return sh
        ? `${use(sh, 'choose')}(${child(e.condition)},()=>${child(e.consequent)},()=>${child(e.alternate)})`
        : `$.choose(${child(e.condition)},() => ${child(e.consequent)},() => ${child(e.alternate)})`;
    case 'methodCall': {
      if (
        e.object.type === 'identifier' &&
        !bindings.has(e.object.name) &&
        Object.hasOwn(RULES_NAMESPACE_METHODS, e.object.name)
      ) {
        const argCodes = e.args.map((a) => child(a));
        if (sh) return emitSharedNamespace(sh, e.object.name, e.method, argCodes);
        const args = argCodes.map((a) => ', ' + a).join('');
        return `$.ns(${JSON.stringify(e.object.name)},${JSON.stringify(e.method)}${args})`;
      }
      const argCodes = e.args.map((a) => child(a));
      const objCode = child(e.object);
      if (sh) return emitSharedMethod(sh, objCode, e.method, argCodes);
      const args = argCodes.map((a) => ', ' + a).join('');
      return `$.method(${objCode},${JSON.stringify(e.method)}${args})`;
    }
    case 'functionCall': {
      const callee = state.fnMap.get(e.name);
      if (callee) {
        const sep = sh ? ',' : ', ';
        return 'p' + callee.id + '($' + e.args.map((a) => sep + child(a)).join('') + ')';
      }
      if (RULES_CONVERSION_ARITIES.has(e.name)) {
        return sh
          ? `${use(sh, 'conv')}(${JSON.stringify(e.name)},${child(e.args[0]!)})`
          : `$.conv(${JSON.stringify(e.name)},${child(e.args[0]!)})`;
      }
      if (STANDALONE_HELPER_ARITIES.has(e.name)) {
        const argList = e.args.map((a) => child(a)).join(sh ? ',' : ', ');
        if (sh) {
          const fnAlias = use(sh, e.name);
          return STATEFUL_HELPERS.has(e.name) ? `${fnAlias}($,${argList})` : `${fnAlias}(${argList})`;
        }
        return '$.' + e.name + '(' + argList + ')';
      }
      return reject('Unknown function ' + e.name);
    }
    case 'boundedOp': {
      if (e.op === 'append') {
        const lx = child(e.list);
        const sy = child(e.suffix);
        return sh
          ? `${use(sh, 'append')}($,${lx},${sy},${e.limit})`
          : `$.append(${lx},${sy},${e.limit})`;
      }
      if (e.op === 'fold') {
        const accVar = 'v' + state.nextId++;
        const itemVar = 'v' + state.nextId++;
        const local = new Map(bindings);
        local.set(e.accumulator, accVar);
        local.set(e.item, itemVar);
        const stmts: string[] = [];
        for (const letBinding of e.lets) {
          const valCode = emitExpr(letBinding.value, local, state);
          const v = 'v' + state.nextId++;
          local.set(letBinding.name, v);
          stmts.push(`const ${v} = ${valCode};`);
        }
        const retCode = emitExpr(e.body, local, state);
        const bodyCode = stmts.length ? `{${stmts.join('')}${sh ? '' : ' '}return ${retCode};}` : retCode;
        const listCode = child(e.list);
        const initCode = child(e.initial);
        return sh
          ? `${use(sh, 'fold')}($,${listCode},${initCode},(${accVar},${itemVar})=>${bodyCode},${e.limit})`
          : `$.fold(${listCode},${initCode},(${accVar}, ${itemVar}) => ${bodyCode},${e.limit})`;
      }
      const itemVar = 'v' + state.nextId++;
      const local = new Map(bindings).set(e.item, itemVar);
      const listCode = child(e.list);
      const bodyCode = emitExpr(e.body, local, state);
      return sh
        ? `${use(sh, 'traverse')}($,${JSON.stringify(e.op)},${listCode},${itemVar}=>${bodyCode},${e.limit})`
        : `$.traverse(${JSON.stringify(e.op)},${listCode},${itemVar} => ${bodyCode},${e.limit})`;
    }
    default:
      return reject('Unsupported standalone expression ' + e.type);
  }
}

function emitLets(
  lets: readonly IRLetBinding[],
  scope: Map<string, string>,
  state: EmitState,
  mutableNames?: ReadonlySet<string>,
): string[] {
  const lines: string[] = [];
  for (const letBinding of lets) {
    const val = emitExpr(letBinding.value, scope, state);
    const v = 'v' + state.nextId++;
    scope.set(letBinding.name, v);
    const decl = mutableNames?.has(letBinding.name) ? 'let' : 'const';
    lines.push(state.shared ? `${decl} ${v}=${val};` : `  ${decl} ${v} = ${val};`);
  }
  return lines;
}

function emitFunction(
  checked: CheckedFunction,
  fnMap: ReadonlyMap<string, CheckedFunction>,
  forceExport: boolean,
  budget: number,
  shared?: Set<string>,
): { code: string[]; exportName?: string } {
  const { id, fn, loop } = checked;
  const scope = new Map<string, string>();
  const state: EmitState = { fnMap, nextId: 0, cost: 1, shared };
  const args = fn.parameters.map((param) => {
    const v = 'v' + state.nextId++;
    scope.set(param, v);
    return v;
  });
  const mutable = new Set<string>();
  if (loop && loop.step.kind === 'update') mutable.add(loop.step.target);

  const body = emitLets(fn.lets, scope, state, mutable);
  if (loop) {
    const itemsVar = 'v' + state.nextId++;
    const itemVar = 'v' + state.nextId++;
    const idxVar = 'v' + state.nextId++;
    const loopInput = emitExpr(loop.input, scope, state);
    const listExpr = shared
      ? `${use(shared, 'read')}(${use(shared, 'loopList')}(${loopInput}, ${loop.limit}))`
      : `$.read($.loopList(${loopInput}, ${loop.limit}))`;
    body.push(`  const ${itemsVar} = ${listExpr};`);
    const innerScope = new Map(scope).set(loop.item, itemVar);
    body.push(`  for (let ${idxVar} = 0; ${idxVar} < ${itemsVar}.length; ${idxVar}++) {`);
    body.push(shared ? `    ${use(shared, 'tick')}($);` : '    $.tick();');
    body.push(`    const ${itemVar} = ${itemsVar}[${idxVar}];`);
    if (loop.step.kind === 'guards') {
      for (const guard of loop.step.guards) {
        const cond = emitExpr(guard.condition, innerScope, state);
        const res = emitExpr(guard.result, innerScope, state);
        const condCheck = shared
          ? `${use(shared, 'read')}(${use(shared, 'bool')}(${cond}))`
          : `$.read($.bool(${cond}))`;
        body.push(`    if (${condCheck}) return ${res};`);
      }
    } else {
      const targetVar = scope.get(loop.step.target)!;
      const valCode = emitExpr(loop.step.value, innerScope, state);
      const readVal = shared ? `${use(shared, 'read')}(${valCode})` : `$.read(${valCode})`;
      body.push(`    ${targetVar} = ${readVal};`);
    }
    body.push('  }');
  }
  body.push((shared ? 'return ' : '  return ') + emitExpr(fn.body, scope, state) + ';');
  body.unshift(shared ? `${use(shared, 'tick')}($,${state.cost});` : `  $.tick(${state.cost});`);

  const lines: string[] = [];
  const fnBody = loop
    ? `  try {\n${body.join('\n')}\n  } catch (e) {\n    if (e instanceof ${shared ? use(shared, 'RuleError') : 'RuleError'}) return e;\n    throw e;\n  }`
    : body.join('\n');
  const paramSep = shared ? ',' : ', ';
  const fnHead = shared ? `function p${id}($${args.map((a) => paramSep + a).join('')}){` : `// ${fn.name}\nfunction p${id}($${args.map((a) => paramSep + a).join('')}) {`;
  lines.push(`${fnHead}\n${fnBody}\n}`);
  const shouldExport = forceExport || fn.exported;
  if (shouldExport) {
    if (shared) {
      const mk = use(shared, 'createBudget');
      const exp = use(shared, 'exportVal');
      const rd = use(shared, 'read');
      const dt = use(shared, 'data');
      lines.push(
        `function entry${id}(...args) { if(args.length !== ${args.length}) throw new Error("Invalid argument count"); const $ = ${mk}(${budget}); return ${exp}($, ${rd}(p${id}($, ...args.map(v => ${dt}($, v))))); }\nexport { entry${id} as ${fn.name} };`,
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

function buildSharedImport(specifier: string, used: ReadonlySet<string>): string {
  const names = [...used].sort();
  if (names.length === 0) return '';
  const items = names.map((name) => `${name} as ${SHARED_ALIASES[name]!}`);
  return `import { ${items.join(', ')} } from ${JSON.stringify(specifier)};`;
}

/** Emit a standalone (or shared-runtime-importing) ES module and `.d.mts` stub from a checked Policy IR. */
export function emitStandaloneModule(
  checked: CheckedPolicyIR,
  options?: StandaloneModuleOptions,
): StandaloneModuleResult {
  const { runtimeImport, traceMode } = validateOptions(options);
  const shared = runtimeImport !== undefined ? new Set<string>() : undefined;
  const bodyBlocks: string[] = [];
  const exports: string[] = [];
  const forceExport = checked.program.kind === 'function';
  const budget = checked.expressionLimit;

  for (const fn of checked.functions.values()) {
    const emitted = emitFunction(fn, checked.functions, forceExport, budget, shared);
    bodyBlocks.push(...emitted.code);
    if (emitted.exportName) exports.push(emitted.exportName);
  }
  if (checked.program.transition) {
    const emitted = emitTransitionExports(
      checked,
      {
        emitExpr(expr, scope, costRef) {
          const st: EmitState = { fnMap: checked.functions, nextId: costRef.nextId, cost: costRef.cost, shared };
          const out = emitExpr(expr, scope, st);
          costRef.nextId = st.nextId;
          costRef.cost = st.cost;
          return out;
        },
        emitLets(lets, scope, costRef) {
          const st: EmitState = { fnMap: checked.functions, nextId: costRef.nextId, cost: costRef.cost, shared };
          const out = emitLets(lets, scope, st);
          costRef.nextId = st.nextId;
          costRef.cost = st.cost;
          return out;
        },
        createRuntime: (b) => (shared ? `${use(shared, 'createBudget')}(${b})` : `runtime(${b})`),
        tick: (amount) => (shared ? `${use(shared, 'tick')}($, ${amount})` : `$.tick(${amount})`),
        used: () => (shared ? `${use(shared, 'used')}($)` : '$.used()'),
        data: (expr) => (shared ? `${use(shared, 'data')}($, ${expr})` : `$.data(${expr})`),
        read: (expr) => (shared ? `${use(shared, 'read')}(${expr})` : `$.read(${expr})`),
        exportVal: (expr) => (shared ? `${use(shared, 'exportVal')}($, ${expr})` : `$.exportVal(${expr})`),
        ruleError: () => (shared ? use(shared, 'RuleError') : 'RuleError'),
        limitError: () => (shared ? use(shared, 'ResourceLimitError') : 'ResourceLimitError'),
        floatVal: () => (shared ? use(shared, 'FloatVal') : 'FloatVal'),
        valTag: () => (shared ? use(shared, 'valTag') : 'valTag'),
      },
      traceMode,
    );
    bodyBlocks.push(...emitted.code);
    exports.push(...emitted.exports);
  }

  const preamble = shared ? buildSharedImport(runtimeImport!, shared) : boundedRuntime;
  const code = preamble ? [preamble, ...bodyBlocks] : bodyBlocks;
  const declarationSource = emitStandaloneDeclarations(checked, { traceMode });
  return {
    target: 'standalone',
    moduleSource: code.join('\n\n') + '\n',
    declarationSource,
    exports,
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
