// Specialized expression emitter for standalone and shared-runtime ES modules.
// Emits unboxed IEEE-754 floats, direct JS &&/||/?: without thunk closures,
// direct hoisted fixed-arity non-try/catch runtime calls, tree-shakeable shared
// named imports, and direct null-proto static record literals.
import { isNegatedLiteral } from '../grammar/compile-limits.js';
import {
  RULES_CONVERSION_ARITIES,
  RULES_NAMESPACE_METHODS,
  STANDALONE_HELPER_ARITIES,
  type CheckedFunction,
} from './check.js';
import {
  analyzeExpr,
  canEmitStaticRecord,
  isFloatLiteral,
  isForbiddenKey,
  isMathNamespaceCall,
  isUnaryFloatMath,
  staticMapKey,
  UNKNOWN_FALLIBLE,
  type ExprInfo,
} from './emit-analyze.js';
import { isPureRulesExpr, type IRExpr, type IRLetBinding } from './ir.js';
import { wrapExprLoc, type SourceLocState } from './emit-diagnostics.js';
import type { ShapeRegistry } from './emit-shapes.js';

export interface EmitState {
  fnMap: ReadonlyMap<string, CheckedFunction>;
  fnSummaries: ReadonlyMap<string, ExprInfo>;
  nextId: number;
  cost: number;
  maxTemp: number;
  shared?: Set<string>;
  shapes?: ShapeRegistry;
  sourceLocs?: SourceLocState;
}

// Compact collision-free aliases for shared-runtime named imports: uppercase A-Z
// for the hottest operators, 2-char _*/$* for remaining helpers (disjoint from
// locals v<n>, temps q/w/u/z/_t<n>, functions p<n>, shapes _S<n>/_E<n>/_sp, and globals).
const SHARED_ALIASES: Readonly<Record<string, string>> = {
  fMem: 'A', fAdd: 'B', tick: 'C', fRec: 'D', fAn: 'E', fEq: 'F',
  fSub: 'G', fMul: 'H', fGt: 'I', fNe: 'J', fNb: 'K', fOr: 'L',
  fLt: 'M', fDiv: 'N', fMl: 'O', fIx: 'P', fLe: 'Q', fNt: 'R',
  fGe: 'S', fM: 'T', fIn: 'U', fCf: 'V', fCi: 'W', fM1: 'X',
  fExp: 'Y', chain: 'Z',
  createBudget: '_a', used: '_b', read: '_c', data: '_d', exportVal: '_e',
  RuleError: '_f', ResourceLimitError: '_g', valTag: '_h',
  logical: '_i', binary: '_j', neg: '_k', not: '_l', choose: '_m',
  makeList: '_n', makeRecord: '_o', bool: '_p', member: '_q',
  index: '_r', indexAt: '_s', slice: '_t', inOp: '_u', isOp: '_v',
  method: '_w', ns: '_x', conv: '_y', flt: '_z', bytes: '_A',
  size: '_B', replaceAt: '_C', range: '_D', locate: '_E', sorted: '_F',
  omit: '_G', eq: '_H', traverse: '_I', fold: '_J',
  append: '_K', loopList: '_L', kind: '_M', fail: '_N', abs: '_O', sign: '_P',
  nsMath: '_Q', nsTimestamp: '_R', nsDuration: '_S',
  methodSize: '_T', mapGet: '_U', mapKeys: '_V', mapValues: '_W',
  mapDiff: '_X', mapDiffMethod: '_Y', bytesMethod: '_Z', temporalMethod: '_0',
  strMethod: '_1', strMatches: '_2', strSplit: '_3', strReplace: '_4',
  listToSet: '_5', listMethod: '_6', collHas: '_7', setOp: '_8',
  fTk: '_9', fCb: '$a', fNg: '$b', fMod: '$c', fMnan: '$d',
  fMrnd: '$e', fMabs: '$f', fMpow: '$g', fMkSp: '$h', fRegSp: '$i',
  fMsin: '$j', fMcos: '$k', fMlog1p: '$l', withRecord: '$m', concat: '$n',
};

const STATEFUL_HELPERS = new Set(['replaceAt', 'range', 'locate', 'sorted', 'chain', 'omit', 'withRecord']);
const STR_ZERO_ARG_METHODS = new Set(['lower', 'upper', 'trim', 'toUtf8']);
const BYTES_ZERO_ARG_METHODS = new Set(['toBase64', 'toHexString']);
const MAP_DIFF_METHODS = new Set(['addedKeys', 'removedKeys', 'changedKeys', 'affectedKeys', 'unchangedKeys']);
const TEMPORAL_METHODS = new Set([
  'seconds', 'nanos', 'toMillis', 'year', 'month', 'day', 'hours', 'minutes',
  'dayOfWeek', 'dayOfYear', 'date', 'time',
]);
const LIST_ONE_ARG_METHODS = new Set(['concat', 'join', 'removeAll']);
const COLL_HAS_METHODS = new Set(['hasAll', 'hasAny', 'hasOnly']);
const SET_OP_METHODS = new Set(['union', 'difference', 'intersection']);

const IDENT_KEY_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const BINARY_FAST_HELPER: Readonly<Record<string, string>> = {
  '+': 'fAdd', '-': 'fSub', '*': 'fMul', '/': 'fDiv', '%': 'fMod',
  '<': 'fLt', '<=': 'fLe', '>': 'fGt', '>=': 'fGe', '==': 'fEq', '!=': 'fNe',
};

const PORTABLE_UNARY_MATH: Readonly<Record<string, string>> = {
  sin: 'fMsin', cos: 'fMcos', log1p: 'fMlog1p',
};

function reject(message: string): never {
  throw new Error(message);
}

export function useShared(shared: Set<string>, name: string): string {
  shared.add(name);
  return SHARED_ALIASES[name] ?? reject('Unknown shared runtime export ' + name);
}

export function buildSharedImport(specifier: string, used: ReadonlySet<string>): string {
  const names = [...used].sort();
  if (names.length === 0) return '';
  const items = names.map((name) => `${name} as ${SHARED_ALIASES[name]!}`);
  return `import{${items.join(',')}} from ${JSON.stringify(specifier)};`;
}

function fastRef(sh: Set<string> | undefined, name: string): string {
  return sh ? useShared(sh, name) : name;
}

const SHORT_TEMPS = ['q', 'w', 'u', 'z'] as const;

function tempName(depth: number): string {
  return depth < SHORT_TEMPS.length ? SHORT_TEMPS[depth]! : '_t' + depth;
}

function allocTemp(state: EmitState, depth: number): string {
  if (depth + 1 > state.maxTemp) state.maxTemp = depth + 1;
  return tempName(depth);
}

export function emitTempDecl(maxTemp: number, indent: string): string | undefined {
  if (maxTemp <= 0) return undefined;
  const names: string[] = [];
  for (let i = 0; i < maxTemp; i++) names.push(tempName(i));
  return `${indent}let ${names.join(indent ? ', ' : ',')};`;
}

function formatPropAssign(target: string, key: string, val: string): string {
  return key !== '__proto__' && IDENT_KEY_RE.test(key)
    ? `${target}.${key}=${val}`
    : `${target}[${JSON.stringify(key)}]=${val}`;
}

function emitFloatNumber(value: number): string {
  if (Object.is(value, -0)) return '(-0)';
  if (Number.isNaN(value)) return 'NaN';
  if (value === Infinity) return 'Infinity';
  if (value === -Infinity) return '(-Infinity)';
  const raw = JSON.stringify(value);
  return value < 0 ? `(${raw})` : raw;
}

function emitLiteral(expr: Extract<IRExpr, { type: 'literal' }>, sh?: Set<string>): string {
  if (expr.value instanceof Uint8Array) {
    const arr = `[${Array.from(expr.value).join(',')}]`;
    return sh ? `${useShared(sh, 'bytes')}(${arr})` : `$.bytes(${arr})`;
  }
  if (typeof expr.value === 'number') {
    return isFloatLiteral(expr) ? emitFloatNumber(expr.value) : `${expr.raw}n`;
  }
  return JSON.stringify(expr.value);
}

function emitSharedNamespace(
  sh: Set<string>,
  space: string,
  method: string,
  argCodes: string[],
): string {
  const joined = argCodes.map((a) => `,${a}`).join('');
  if (space === 'math') return `${useShared(sh, 'nsMath')}(${JSON.stringify(method)}${joined})`;
  if (space === 'timestamp') return `${useShared(sh, 'nsTimestamp')}(${JSON.stringify(method)}${joined})`;
  if (space === 'duration') return `${useShared(sh, 'nsDuration')}(${JSON.stringify(method)}${joined})`;
  return `${useShared(sh, 'ns')}(${JSON.stringify(space)},${JSON.stringify(method)}${joined})`;
}

function emitSharedMethod(
  sh: Set<string>,
  objCode: string,
  name: string,
  args: string[],
): string {
  const n = args.length;
  if (n === 0) {
    if (name === 'size') return `${useShared(sh, 'methodSize')}(${objCode})`;
    if (name === 'keys') return `${useShared(sh, 'mapKeys')}($,${objCode})`;
    if (name === 'values') return `${useShared(sh, 'mapValues')}($,${objCode})`;
    if (name === 'toSet') return `${useShared(sh, 'listToSet')}($,${objCode})`;
    if (STR_ZERO_ARG_METHODS.has(name)) return `${useShared(sh, 'strMethod')}(${objCode},${JSON.stringify(name)})`;
    if (BYTES_ZERO_ARG_METHODS.has(name)) return `${useShared(sh, 'bytesMethod')}(${objCode},${JSON.stringify(name)})`;
    if (MAP_DIFF_METHODS.has(name)) return `${useShared(sh, 'mapDiffMethod')}($,${objCode},${JSON.stringify(name)})`;
    if (TEMPORAL_METHODS.has(name)) return `${useShared(sh, 'temporalMethod')}(${objCode},${JSON.stringify(name)})`;
  } else if (n === 1) {
    const a0 = args[0]!;
    if (name === 'matches') return `${useShared(sh, 'strMatches')}($,${objCode},${a0})`;
    if (name === 'split') return `${useShared(sh, 'strSplit')}($,${objCode},${a0})`;
    if (name === 'diff') return `${useShared(sh, 'mapDiff')}(${objCode},${a0})`;
    if (LIST_ONE_ARG_METHODS.has(name)) return `${useShared(sh, 'listMethod')}($,${objCode},${JSON.stringify(name)},${a0})`;
    if (COLL_HAS_METHODS.has(name)) return `${useShared(sh, 'collHas')}($,${objCode},${JSON.stringify(name)},${a0})`;
    if (SET_OP_METHODS.has(name)) return `${useShared(sh, 'setOp')}($,${objCode},${JSON.stringify(name)},${a0})`;
  } else if (n === 2) {
    if (name === 'get') return `${useShared(sh, 'mapGet')}(${objCode},${args[0]!},${args[1]!})`;
    if (name === 'replace') return `${useShared(sh, 'strReplace')}($,${objCode},${args[0]!},${args[1]!})`;
  }
  const rest = args.map((a) => `,${a}`).join('');
  return `${useShared(sh, 'method')}($,${objCode},${JSON.stringify(name)}${rest})`;
}

function emitInlineIs(valCode: string, expr: IRExpr, typeName: string): string | undefined {
  switch (typeName) {
    case 'float': return `(typeof ${valCode} === 'number')`;
    case 'int': return `(typeof ${valCode} === 'bigint')`;
    case 'bool': return `(typeof ${valCode} === 'boolean')`;
    case 'string': return `(typeof ${valCode} === 'string')`;
    case 'null': return `(${valCode} === null)`;
    case 'list': return `Array.isArray(${valCode})`;
    case 'number':
      return expr.type === 'identifier'
        ? `(typeof ${valCode} === 'number' || typeof ${valCode} === 'bigint')`
        : undefined;
    default:
      return undefined;
  }
}

function emitDirectBinary(
  op: string,
  a: string,
  b: string,
  li: ExprInfo,
  ri: ExprInfo,
  sh?: Set<string>,
): string | undefined {
  if (li.mayFail || ri.mayFail) return undefined;
  if (op === '+' || op === '-' || op === '*' || op === '/' || op === '%') {
    if (li.kind === 'float' && ri.kind === 'float') return `(${a} ${op} ${b})`;
    if (li.kind === 'float' && ri.kind === 'int') return `(${a} ${op} Number(${b}))`;
    if (li.kind === 'int' && ri.kind === 'float') return `(Number(${a}) ${op} ${b})`;
    return undefined;
  }
  if (op === '<' || op === '<=' || op === '>' || op === '>=') {
    if (li.kind === 'float' && ri.kind === 'float') return `(${a} ${op} ${b})`;
    if (li.kind === 'float' && ri.kind === 'int') return `(${a} ${op} Number(${b}))`;
    if (li.kind === 'int' && ri.kind === 'float') return `(Number(${a}) ${op} ${b})`;
    if (li.kind === 'int' && ri.kind === 'int') return `(${a} ${op} ${b})`;
    if (li.kind === 'string' && ri.kind === 'string') return `(${a} ${op} ${b})`;
    return undefined;
  }
  if (op === '==' || op === '!=') {
    const jsOp = op === '==' ? '===' : '!==';
    if (
      (li.kind === 'float' && ri.kind === 'float') ||
      (li.kind === 'int' && ri.kind === 'int') ||
      (li.kind === 'bool' && ri.kind === 'bool') ||
      (li.kind === 'string' && ri.kind === 'string') ||
      (li.kind === 'null' && ri.kind === 'null')
    ) {
      return `${fastRef(sh, 'fTk')}($,${a} ${jsOp} ${b})`;
    }
  }
  return undefined;
}

function emitArrowBody(
  lets: readonly IRLetBinding[],
  body: IRExpr,
  local: Map<string, string>,
  localTypes: Map<string, ExprInfo>,
  state: EmitState,
  tempDepth: number,
): string {
  const sh = state.shared;
  const stmts: string[] = [];
  for (const letBinding of lets) {
    const info = analyzeExpr(letBinding.value, localTypes, state.fnSummaries);
    const valCode = emitExpr(letBinding.value, local, localTypes, state, tempDepth);
    const v = 'v' + state.nextId++;
    local.set(letBinding.name, v);
    localTypes.set(letBinding.name, info);
    stmts.push(sh ? `const ${v}=${valCode};` : `const ${v} = ${valCode};`);
  }
  const retCode = emitExpr(body, local, localTypes, state, tempDepth);
  if (stmts.length === 0) return retCode;
  const sep = sh ? '' : ' ';
  return `{${stmts.join('')}${sep}return ${retCode};}`;
}

export function emitExpr(
  e: IRExpr,
  bindings: ReadonlyMap<string, string>,
  types: ReadonlyMap<string, ExprInfo>,
  state: EmitState,
  tempDepth = 0,
): string {
  const code = emitExprRaw(e, bindings, types, state, tempDepth);
  return state.sourceLocs
    ? wrapExprLoc(e, code, bindings, types, state.fnSummaries, state.sourceLocs)
    : code;
}

function emitExprRaw(
  e: IRExpr,
  bindings: ReadonlyMap<string, string>,
  types: ReadonlyMap<string, ExprInfo>,
  state: EmitState,
  tempDepth = 0,
): string {
  state.cost++;
  const sh = state.shared;
  const f = (name: string) => fastRef(sh, name);
  const child = (
    v: IRExpr,
    scope = bindings,
    env = types,
    depth = tempDepth,
  ) => emitExpr(v, scope, env, state, depth);

  switch (e.type) {
    case 'literal':
      return emitLiteral(e, sh);
    case 'identifier':
      return bindings.get(e.name) ?? reject('Undeclared binding ' + e.name);
    case 'memberAccess': {
      const obj = child(e.object);
      const prop = JSON.stringify(e.property);
      if (isForbiddenKey(e.property)) {
        return sh ? `${useShared(sh, 'member')}(${obj},${prop})` : `$.member(${obj},${prop})`;
      }
      return `${f('fMem')}(${obj},${prop})`;
    }
    case 'bracketAccess':
      return `${f('fIx')}(${child(e.index)},${child(e.object)})`;
    case 'sliceAccess': {
      const args = `${child(e.object)},${child(e.start)},${child(e.end)}`;
      return sh ? `${useShared(sh, 'slice')}($,${args})` : `$.slice(${args})`;
    }
    case 'listLiteral': {
      const sep = sh ? ',' : ', ';
      const elems = e.elements.map((el) => child(el));
      const literal = `[${elems.join(sep)}]`;
      if (e.elements.length > 4096) {
        return sh ? `${useShared(sh, 'makeList')}(${literal})` : `$.makeList(${literal})`;
      }
      const allSafe = e.elements.every((el) => !analyzeExpr(el, types, state.fnSummaries).mayFail);
      return allSafe ? literal : `${f('fMl')}(${literal})`;
    }
    case 'mapLiteral': {
      if (canEmitStaticRecord(e.entries)) {
        const keys = e.entries.map(({ key }) => staticMapKey(key)!);
        const shapeId = state.shapes?.lookup(keys);
        let allSafe = true;
        for (const { value } of e.entries) {
          if (analyzeExpr(value, types, state.fnSummaries).mayFail) allSafe = false;
        }
        if (shapeId !== undefined) {
          const vals = e.entries.map(({ value }) => child(value));
          const inst = `new _S${shapeId}(${vals.join(',')})`;
          return allSafe ? inst : `${f('fRec')}(${inst})`;
        }
        const ctor = sh ? useShared(sh, 'fM') : '_M';
        if (keys.length === 0) return `new ${ctor}()`;
        const t = allocTemp(state, tempDepth);
        const assigns = e.entries.map(({ value }, i) =>
          formatPropAssign(t, keys[i]!, child(value, bindings, types, tempDepth + 1)),
        );
        const inst = `(${t}=new ${ctor}(),${assigns.join(',')},${t})`;
        return allSafe ? inst : `${f('fRec')}(${inst})`;
      }
      const pairs = e.entries.map(({ key, value }) => {
        const k = staticMapKey(key);
        const kExpr = k !== undefined ? JSON.stringify(k) : child(key);
        return `[${kExpr},${child(value)}]`;
      });
      const sep = sh ? ',' : ', ';
      return sh
        ? `${useShared(sh, 'makeRecord')}([${pairs.join(sep)}])`
        : `$.makeRecord([${pairs.join(sep)}])`;
    }
    case 'unaryOp': {
      if (e.op === '!') {
        const opInfo = analyzeExpr(e.operand, types, state.fnSummaries);
        const opCode = child(e.operand);
        return !opInfo.mayFail && opInfo.kind === 'bool' ? `(!${opCode})` : `${f('fNt')}(${opCode})`;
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
      const opInfo = analyzeExpr(e.operand, types, state.fnSummaries);
      const opCode = child(e.operand);
      return !opInfo.mayFail && opInfo.kind === 'float' ? `(-(${opCode}))` : `${f('fNg')}(${opCode})`;
    }
    case 'binaryOp': {
      const li = analyzeExpr(e.left, types, state.fnSummaries);
      const ri = analyzeExpr(e.right, types, state.fnSummaries);
      if (e.op === '&&' || e.op === '||') {
        const a = child(e.left);
        if (!li.mayFail && li.kind === 'bool') {
          const b = child(e.right);
          if (!ri.mayFail && ri.kind === 'bool') return `(${a} ${e.op} ${b})`;
          const rhs = ri.kind === 'bool' ? b : `${f('fCb')}(${b})`;
          return e.op === '&&' ? `(${a}?${rhs}:false)` : `(${a}?true:${rhs})`;
        }
        const t = allocTemp(state, tempDepth);
        const b = child(e.right, bindings, types, tempDepth + 1);
        return e.op === '&&'
          ? `((${t}=${a})===false?false:${f('fAn')}(${t},${b}))`
          : `((${t}=${a})===true?true:${f('fOr')}(${t},${b}))`;
      }
      const a = child(e.left);
      const b = child(e.right);
      const direct = emitDirectBinary(e.op, a, b, li, ri, sh);
      if (direct) return direct;
      const helper = BINARY_FAST_HELPER[e.op];
      if (helper) {
        const stateful = helper === 'fEq' || helper === 'fNe';
        return stateful ? `${f(helper)}($,${a},${b})` : `${f(helper)}(${a},${b})`;
      }
      return sh
        ? `${useShared(sh, 'binary')}($,${JSON.stringify(e.op)},${a},${b})`
        : `$.binary(${JSON.stringify(e.op)},${a},${b})`;
    }
    case 'inExpr': {
      const ci = analyzeExpr(e.collection, types, state.fnSummaries);
      const ei = analyzeExpr(e.element, types, state.fnSummaries);
      const coll = child(e.collection);
      const el = child(e.element);
      if (!ci.mayFail && ci.kind === 'map' && !ei.mayFail && ei.kind === 'string') {
        return `Object.hasOwn(${coll},${el})`;
      }
      return `${f('fIn')}($,${coll},${el})`;
    }
    case 'isExpr': {
      const vi = analyzeExpr(e.value, types, state.fnSummaries);
      const val = child(e.value);
      if (!vi.mayFail) {
        const inline = emitInlineIs(val, e.value, e.typeName);
        if (inline) return inline;
      }
      const tName = JSON.stringify(e.typeName);
      return sh ? `${useShared(sh, 'isOp')}(${val},${tName})` : `$.isOp(${val},${tName})`;
    }
    case 'ternary': {
      const ci = analyzeExpr(e.condition, types, state.fnSummaries);
      const cond = child(e.condition);
      const cons = child(e.consequent);
      const alt = child(e.alternate);
      if (!ci.mayFail && ci.kind === 'bool') return `(${cond}?${cons}:${alt})`;
      const t = allocTemp(state, tempDepth);
      const errBranch = ci.kind === 'bool' ? t : `${f('fNb')}(${t})`;
      return `((${t}=${cond})===true?${cons}:${t}===false?${alt}:${errBranch})`;
    }
    case 'methodCall': {
      if (isMathNamespaceCall(e, (name) => bindings.has(name))) {
        if (isUnaryFloatMath(e.method) && e.args.length === 1) {
          const a0Info = analyzeExpr(e.args[0]!, types, state.fnSummaries);
          const a0 = child(e.args[0]!);
          const fn = Object.hasOwn(PORTABLE_UNARY_MATH, e.method)
            ? f(PORTABLE_UNARY_MATH[e.method]!)
            : `Math.${e.method}`;
          if (!a0Info.mayFail && a0Info.kind === 'float') return `${fn}(${a0})`;
          if (!a0Info.mayFail && a0Info.kind === 'int') return `${fn}(Number(${a0}))`;
          return `${f('fM1')}(${fn},${JSON.stringify(e.method)},${a0})`;
        }
        if (e.method === 'isNaN' && e.args.length === 1) {
          const a0Info = analyzeExpr(e.args[0]!, types, state.fnSummaries);
          const a0 = child(e.args[0]!);
          return !a0Info.mayFail && a0Info.kind === 'float' ? `Number.isNaN(${a0})` : `${f('fMnan')}(${a0})`;
        }
        if (e.method === 'round' && e.args.length === 1) {
          const a0Info = analyzeExpr(e.args[0]!, types, state.fnSummaries);
          const a0 = child(e.args[0]!);
          return !a0Info.mayFail && a0Info.kind === 'int' ? a0 : `${f('fMrnd')}(${a0})`;
        }
        if (e.method === 'abs' && e.args.length === 1) {
          const a0Info = analyzeExpr(e.args[0]!, types, state.fnSummaries);
          const a0 = child(e.args[0]!);
          return !a0Info.mayFail && a0Info.kind === 'float' ? `Math.abs(${a0})` : `${f('fMabs')}(${a0})`;
        }
        if (e.method === 'pow' && e.args.length === 2) {
          const i0 = analyzeExpr(e.args[0]!, types, state.fnSummaries);
          const i1 = analyzeExpr(e.args[1]!, types, state.fnSummaries);
          const a0 = child(e.args[0]!);
          const a1 = child(e.args[1]!);
          if (!i0.mayFail && !i1.mayFail) {
            if (i0.kind === 'float' && i1.kind === 'float') return `Math.pow(${a0},${a1})`;
            if (i0.kind === 'float' && i1.kind === 'int') return `Math.pow(${a0},Number(${a1}))`;
            if (i0.kind === 'int' && i1.kind === 'float') return `Math.pow(Number(${a0}),${a1})`;
          }
          return `${f('fMpow')}(${a0},${a1})`;
        }
      }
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
        const a0Info = analyzeExpr(e.args[0]!, types, state.fnSummaries);
        const a0 = child(e.args[0]!);
        if (e.name === 'float') {
          if (!a0Info.mayFail && a0Info.kind === 'float') return a0;
          if (!a0Info.mayFail && a0Info.kind === 'int') return `Number(${a0})`;
          return `${f('fCf')}(${a0})`;
        }
        if (e.name === 'int') {
          return !a0Info.mayFail && a0Info.kind === 'int' ? a0 : `${f('fCi')}(${a0})`;
        }
        const convName = JSON.stringify(e.name);
        return sh ? `${useShared(sh, 'conv')}(${convName},${a0})` : `$.conv(${convName},${a0})`;
      }
      if (STANDALONE_HELPER_ARITIES.has(e.name)) {
        if (e.name === 'when' && e.args.length === 2) {
          const ci = analyzeExpr(e.args[0]!, types, state.fnSummaries);
          const vi = analyzeExpr(e.args[1]!, types, state.fnSummaries);
          const cond = child(e.args[0]!);
          const val = child(e.args[1]!);
          const cons = vi.mayFail ? `${f('fMl')}([${val}])` : `[${val}]`;
          if (!ci.mayFail && ci.kind === 'bool') return `(${cond}?${cons}:[])`;
          const t = allocTemp(state, tempDepth);
          const errBranch = ci.kind === 'bool' ? t : `${f('fNb')}(${t})`;
          return `((${t}=${cond})===true?${cons}:${t}===false?[]:${errBranch})`;
        }
        if ((e.name === 'abs' || e.name === 'sign') && e.args.length === 1) {
          const a0Info = analyzeExpr(e.args[0]!, types, state.fnSummaries);
          const a0 = child(e.args[0]!);
          if (!a0Info.mayFail && a0Info.kind === 'float') return `Math.${e.name}(${a0})`;
          return sh ? `${useShared(sh, e.name)}(${a0})` : `$.${e.name}(${a0})`;
        }
        const rtName = e.name === 'with' ? 'withRecord' : e.name;
        const argList = e.args.map((a) => child(a)).join(sh ? ',' : ', ');
        if (sh) {
          const fnAlias = useShared(sh, rtName);
          return STATEFUL_HELPERS.has(rtName) ? `${fnAlias}($,${argList})` : `${fnAlias}(${argList})`;
        }
        return `$.${rtName}(${argList})`;
      }
      return reject('Unknown function ' + e.name);
    }
    case 'boundedOp': {
      if (e.op === 'append') {
        const lx = child(e.list);
        const sy = child(e.suffix);
        return sh
          ? `${useShared(sh, 'append')}($,${lx},${sy},${e.limit})`
          : `$.append(${lx},${sy},${e.limit})`;
      }
      if (e.op === 'concat') {
        const lx = child(e.list);
        if (sh) return `${useShared(sh, 'concat')}($,${lx},${e.limit})`;
        return `$.concat(${lx},${e.limit})`;
      }
      if (e.op === 'fold') {
        const accVar = 'v' + state.nextId++;
        const itemVar = 'v' + state.nextId++;
        const local = new Map(bindings);
        const localTypes = new Map(types);
        local.set(e.accumulator, accVar);
        local.set(e.item, itemVar);
        localTypes.set(e.accumulator, UNKNOWN_FALLIBLE);
        localTypes.set(e.item, UNKNOWN_FALLIBLE);
        const bodyCode = emitArrowBody(e.lets, e.body, local, localTypes, state, tempDepth);
        const listCode = child(e.list);
        const initCode = child(e.initial);
        return sh
          ? `${useShared(sh, 'fold')}($,${listCode},${initCode},(${accVar},${itemVar})=>${bodyCode},${e.limit})`
          : `$.fold(${listCode},${initCode},(${accVar}, ${itemVar}) => ${bodyCode},${e.limit})`;
      }
      const itemVar = 'v' + state.nextId++;
      const local = new Map(bindings).set(e.item, itemVar);
      const localTypes = new Map(types).set(e.item, UNKNOWN_FALLIBLE);
      const listCode = child(e.list);
      const bodyCode = emitArrowBody(e.lets, e.body, local, localTypes, state, tempDepth);
      return sh
        ? `${useShared(sh, 'traverse')}($,${JSON.stringify(e.op)},${listCode},${itemVar}=>${bodyCode},${e.limit})`
        : `$.traverse(${JSON.stringify(e.op)},${listCode},${itemVar} => ${bodyCode},${e.limit})`;
    }
    default:
      return reject('Unsupported standalone expression ' + e.type);
  }
}
