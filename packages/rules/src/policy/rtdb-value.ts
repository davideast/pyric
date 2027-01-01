// Value, map `.get()`, and conditional snapshot ternary lowering for RTDB policy expressions.
import type { Expression } from '../grammar/FirestoreAST.js';
import { field } from './firestore.js';
import {
  appendStaticChild,
  isSafeRtdbChildKey,
  safeDynamicChildKeyGuard,
} from './rtdb-bindings.js';
import {
  EmissionLimitError,
  RecordedProblemError,
  SAFE_INT_MAX,
  arithGuards,
  combineAndDedup,
  filterUnsubsumedGuards,
  guardPrefix,
  inferLiteralKind,
  isNullableSnap,
  isStandaloneMathCall,
  mergeGuards,
  nonZeroConstantNumber,
  safeStringLiteral,
  sameGuards,
  snapExists,
  snapHasChildren,
  snapIsMap,
  withGuards,
  type LetEntry,
  type Polarity,
  type RtdbTerm,
  type ValueKind,
} from './rtdb-expr-helpers.js';

export type KnownKinds = ReadonlyMap<string, 'map' | 'string'>;
export const EMPTY_KINDS: KnownKinds = new Map();

export interface RtdbLowerCtx {
  readonly inputs: Set<string>;
  readonly features: Set<string>;
  readonly usedLets: Set<LetEntry>;
  readonly failedLets: Set<LetEntry>;
  readonly boolCache: Map<LetEntry, Map<string, RtdbTerm>>;
  readonly valueCache: Map<LetEntry, Map<string, RtdbTerm>>;
  readonly defBoolCache: Map<LetEntry, boolean>;
  readonly allowClosedSchema: boolean;
  readonly isNewDataRoot: (path: string) => boolean;
  readonly recordProblem: (msg: string) => void;
  readonly fail: (msg: string) => never;
  readonly tryCapture: <T>(fn: () => T) => T | undefined;
  readonly makeTerm: (
    text: string,
    kind: ValueKind,
    guards?: readonly string[],
    extra?: Omit<RtdbTerm, 'text' | 'kind' | 'guards'>,
  ) => RtdbTerm;
  readonly resolveBinding: (path: string) => RtdbTerm;
  readonly stepMember: (base: RtdbTerm, parts: readonly string[], label: string) => RtdbTerm;
  readonly narrow: (term: RtdbTerm, kind: 'number' | 'string' | 'boolean') => RtdbTerm | undefined;
  readonly recordClosedSchema: (path: readonly string[], keys: readonly string[]) => void;
  readonly emitValue: (
    node: Expression,
    expectedKind: 'number' | 'string' | 'boolean' | undefined,
    env: ReadonlyMap<string, LetEntry>,
  ) => RtdbTerm;
  readonly emitBool: (
    node: Expression,
    pol: Polarity,
    env: ReadonlyMap<string, LetEntry>,
    knownKinds: KnownKinds,
    uncond: boolean,
  ) => RtdbTerm;
}

function resolveLetValue(
  ctx: RtdbLowerCtx,
  entry: LetEntry,
  expectedKind: 'number' | 'string' | 'boolean' | undefined,
): RtdbTerm {
  ctx.usedLets.add(entry);
  if (ctx.failedLets.has(entry)) throw new RecordedProblemError('');
  const cacheKey = expectedKind ?? 'any';
  let cached = ctx.valueCache.get(entry);
  if (!cached) { cached = new Map(); ctx.valueCache.set(entry, cached); }
  const hit = cached.get(cacheKey);
  if (hit) return hit;
  try {
    const computed = ctx.emitValue(entry.expr, expectedKind, entry.env);
    cached.set(cacheKey, computed);
    return computed;
  } catch (error) {
    if (error instanceof EmissionLimitError) throw error;
    ctx.failedLets.add(entry);
    if (error instanceof RecordedProblemError) throw error;
    return ctx.fail(error instanceof Error ? error.message : String(error));
  }
}

export function extractRtdbKeyList(
  ctx: RtdbLowerCtx,
  arg: Expression,
  env: ReadonlyMap<string, LetEntry>,
  label: string,
): string[] {
  const term = ctx.emitValue(arg, undefined, env);
  if (term.kind !== 'stringList' || !term.stringList) {
    return ctx.fail('Unsupported RTDB ' + label + ' argument: expected string list');
  }
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const k of term.stringList) {
    if (!isSafeRtdbChildKey(k)) return ctx.fail('Unsupported RTDB key in ' + label + ': ' + JSON.stringify(k));
    if (!seen.has(k)) { seen.add(k); keys.push(k); }
  }
  return keys;
}

function emitMapGet(
  ctx: RtdbLowerCtx,
  recvNode: Expression,
  keyNode: Expression,
  defNode: Expression,
  env: ReadonlyMap<string, LetEntry>,
): RtdbTerm {
  const isNullDef = defNode.type === 'literal' && defNode.value === null;
  const isEmptyMapDef = defNode.type === 'mapLiteral' && defNode.entries.length === 0;
  const recv = ctx.tryCapture(() => ctx.emitValue(recvNode, undefined, env));
  const isLitKey = keyNode.type === 'literal' && typeof keyNode.value === 'string';
  const keyTerm = isLitKey ? undefined : ctx.tryCapture(() => ctx.emitValue(keyNode, 'string', env));
  if (!isNullDef && !isEmptyMapDef) {
    ctx.recordProblem('Unsupported RTDB .get() default: only null or {} is supported');
  }
  if (!recv || (!isLitKey && !keyTerm) || (!isNullDef && !isEmptyMapDef)) throw new RecordedProblemError('');
  ctx.features.add('map.get');
  const fallback: 'null' | 'absentEmptyMap' = isEmptyMapDef ? 'absentEmptyMap' : 'null';
  if (recv.kind === 'emptyMap') {
    if (isLitKey) {
      return isEmptyMapDef ? ctx.makeTerm('{}', 'emptyMap', recv.guards) : ctx.makeTerm('null', 'null', recv.guards);
    }
    const strKey = ctx.narrow(keyTerm!, 'string');
    if (!strKey) return ctx.fail('RTDB .get() key must be a string');
    const g = mergeGuards(recv.guards, strKey.guards);
    return isEmptyMapDef ? ctx.makeTerm('{}', 'emptyMap', g) : ctx.makeTerm('null', 'null', g);
  }
  if (!recv.snapshotNode) return ctx.fail('RTDB .get() requires a map snapshot receiver');
  const nextDepth = (recv.pathDepth ?? 0) + 1;
  if (nextDepth > 32) return ctx.fail('RTDB snapshot path exceeds max depth (32)');
  const recvMapGuard = recv.fallback === 'alwaysMap' ? [] : [snapIsMap(recv)];
  if (isLitKey) {
    const lit = keyNode.value as string;
    if (!isSafeRtdbChildKey(lit)) return ctx.fail('Unsupported RTDB .get() key: ' + JSON.stringify(lit));
    const childExpr = appendStaticChild(recv.snapshotNode, lit);
    const staticPath = recv.staticNewDataPath ? [...recv.staticNewDataPath, lit] : undefined;
    return ctx.makeTerm(childExpr + '.val()', 'unknown', mergeGuards(recv.guards, recvMapGuard), {
      snapshotNode: childExpr,
      staticNewDataPath: staticPath,
      pathDepth: nextDepth,
      fallback,
      activeCond: recv.activeCond,
    });
  }
  const strKey = ctx.narrow(keyTerm!, 'string');
  if (!strKey) return ctx.fail('RTDB .get() dynamic key must be a string');
  const keyGuard = safeDynamicChildKeyGuard(strKey.text);
  const childExpr = `${recv.snapshotNode}.child(${strKey.text})`;
  // Keep `keyGuard` in `guards` (not `activeCond`) so traversal/invalid keys fail closed under both polarities.
  return ctx.makeTerm(childExpr + '.val()', 'unknown', mergeGuards(recv.guards, recvMapGuard, strKey.guards, [keyGuard]), {
    snapshotNode: childExpr,
    pathDepth: nextDepth,
    fallback,
    activeCond: recv.activeCond,
  });
}

function buildConditionalSnapshot(
  ctx: RtdbLowerCtx,
  condNode: Expression,
  snap: RtdbTerm,
  fallback: 'null' | 'emptyMap',
  fallbackGuards: readonly string[],
  takeOnFalse: boolean,
  env: ReadonlyMap<string, LetEntry>,
): RtdbTerm {
  const condPos = ctx.emitBool(condNode, 'pos', env, EMPTY_KINDS, false);
  let condTest: string;
  let condGuards: readonly string[];
  if (condPos.pureWhenGuarded && !condPos.guards.length) {
    condTest = takeOnFalse ? `(!${condPos.text})` : condPos.text;
    condGuards = [];
  } else {
    const condNeg = ctx.emitBool(condNode, 'neg', env, EMPTY_KINDS, false);
    const pureCond = Boolean(
      condPos.pureWhenGuarded && condNeg.pureWhenGuarded && sameGuards(condPos.guards, condNeg.guards),
    );
    const chosen = takeOnFalse ? condNeg : condPos;
    condTest = pureCond ? chosen.text : withGuards(chosen);
    condGuards = pureCond ? condPos.guards : [`(${withGuards(condPos)} || ${withGuards(condNeg)})`];
  }
  const reqSnapGuards = isNullableSnap(snap) || snap.fallback === 'alwaysMap' || snap.fallback === 'absentEmptyMap'
    ? snap.guards
    : mergeGuards(snap.guards, [snapExists(snap)]);
  const unsubsumed = filterUnsubsumedGuards(reqSnapGuards, condTest);
  const branchGuards = unsubsumed.length ? [`(!${condTest} || ${guardPrefix(unsubsumed)})`] : [];
  const altGuards = fallbackGuards.length ? [`(${condTest} || ${guardPrefix(fallbackGuards)})`] : [];
  let resultFallback: 'null' | 'alwaysMap';
  if (fallback === 'emptyMap') {
    const provenMap = snap.fallback === 'alwaysMap' ||
      (snap.snapshotNode !== undefined && filterUnsubsumedGuards([snapHasChildren(snap)], condTest).length === 0);
    if (!provenMap) {
      return ctx.fail('Unsupported RTDB ternary map fallback: condition must prove snapshot is a map');
    }
    resultFallback = 'alwaysMap';
  } else {
    if (snap.fallback === 'alwaysMap' || snap.fallback === 'absentEmptyMap') {
      const provenPresent = snap.snapshotNode !== undefined &&
        filterUnsubsumedGuards([snapHasChildren(snap)], condTest).length === 0;
      if (!provenPresent) {
        return ctx.fail('Unsupported RTDB ternary mixing empty-map fallback with null');
      }
    }
    resultFallback = 'null';
  }
  return ctx.makeTerm(snap.text, 'unknown', mergeGuards(condGuards, branchGuards, altGuards), {
    snapshotNode: snap.snapshotNode,
    pathDepth: snap.pathDepth,
    fallback: resultFallback,
    activeCond: combineAndDedup(condTest, snap.activeCond),
  });
}

function emitSnapshotTernary(
  ctx: RtdbLowerCtx,
  node: Extract<Expression, { type: 'ternary' }>,
  yes: RtdbTerm,
  no: RtdbTerm,
  env: ReadonlyMap<string, LetEntry>,
): RtdbTerm | undefined {
  const yesFallback = yes.kind === 'null' ? 'null' : yes.kind === 'emptyMap' ? 'emptyMap' : undefined;
  const noFallback = no.kind === 'null' ? 'null' : no.kind === 'emptyMap' ? 'emptyMap' : undefined;
  if (yes.snapshotNode && noFallback) {
    // Exact compact form for `x is map ? x : {}` on a nullable snapshot with unguarded `{}`.
    if (
      noFallback === 'emptyMap' &&
      !no.guards.length &&
      !yes.typedLeaf &&
      node.condition.type === 'isExpr' &&
      node.condition.typeName === 'map' &&
      field(node.condition.value) &&
      field(node.condition.value) === field(node.consequent) &&
      isNullableSnap(yes)
    ) {
      return ctx.makeTerm(yes.text, 'unknown', yes.guards, {
        snapshotNode: yes.snapshotNode,
        pathDepth: yes.pathDepth,
        fallback: 'alwaysMap',
        activeCond: yes.activeCond,
      });
    }
    return buildConditionalSnapshot(ctx, node.condition, yes, noFallback, no.guards, false, env);
  }
  if (no.snapshotNode && yesFallback) {
    return buildConditionalSnapshot(ctx, node.condition, no, yesFallback, yes.guards, true, env);
  }
  return undefined;
}

export function emitRtdbValue(
  ctx: RtdbLowerCtx,
  node: Expression,
  expectedKind: 'number' | 'string' | 'boolean' | undefined,
  env: ReadonlyMap<string, LetEntry>,
): RtdbTerm {
  const path = field(node);
  if (path) {
    const local = env.get(path);
    if (local) return resolveLetValue(ctx, local, expectedKind);
    const dot = path.indexOf('.');
    if (dot > 0) {
      const headEntry = env.get(path.slice(0, dot));
      if (headEntry) {
        const base = resolveLetValue(ctx, headEntry, undefined);
        const stepped = ctx.stepMember(base, path.slice(dot + 1).split('.'), path);
        return expectedKind ? (ctx.narrow(stepped, expectedKind) ?? stepped) : stepped;
      }
    }
    ctx.inputs.add(path);
    const resolved = ctx.resolveBinding(path);
    return expectedKind ? (ctx.narrow(resolved, expectedKind) ?? resolved) : resolved;
  }
  if (node.type === 'memberAccess') {
    const base = ctx.emitValue(node.object, undefined, env);
    const stepped = ctx.stepMember(base, [node.property], node.property);
    return expectedKind ? (ctx.narrow(stepped, expectedKind) ?? stepped) : stepped;
  }
  if (node.type === 'literal') {
    if (typeof node.value === 'boolean') return ctx.makeTerm(String(node.value), 'boolean', [], { pureWhenGuarded: true });
    if (node.value === null) return ctx.makeTerm('null', 'null');
    if (typeof node.value === 'number') {
      if (!Number.isFinite(node.value) || Object.is(node.value, -0) || Math.abs(node.value) > SAFE_INT_MAX) {
        return ctx.fail('Unsupported RTDB numeric literal: ' + node.raw);
      }
      return ctx.makeTerm(String(node.value), 'number', [], { numVal: node.value });
    }
    if (typeof node.value === 'string') {
      const encoded = safeStringLiteral(node.value);
      if (!encoded) return ctx.fail('Unsupported RTDB string literal');
      return ctx.makeTerm(encoded, 'string');
    }
    return ctx.fail('Unsupported RTDB literal');
  }
  if (node.type === 'mapLiteral') {
    if (node.entries.length === 0) return ctx.makeTerm('{}', 'emptyMap', [], { pureWhenGuarded: true });
    return ctx.fail('Unsupported RTDB expression: mapLiteral');
  }
  if (node.type === 'listLiteral') {
    const items: string[] = [];
    for (const el of node.elements) {
      if (el.type !== 'literal' || typeof el.value !== 'string') {
        return ctx.fail('Unsupported RTDB expression: listLiteral');
      }
      items.push(el.value);
    }
    return ctx.makeTerm('[]', 'stringList', [], { stringList: items });
  }
  if (node.type === 'unaryOp') {
    ctx.features.add(node.op);
    if (node.op === '-') {
      const inner = ctx.narrow(ctx.emitValue(node.operand, 'number', env), 'number');
      if (!inner) return ctx.fail('Unsupported RTDB unary - operand');
      return ctx.makeTerm('(-' + inner.text + ')', 'number', inner.guards, {
        numVal: inner.numVal !== undefined ? -inner.numVal : undefined,
        arith: inner.arith,
      });
    }
    if (node.op === '!') return ctx.emitBool(node, 'pos', env, EMPTY_KINDS, false);
  }
  if (node.type === 'methodCall') {
    if (isStandaloneMathCall(node.object, node.method)) {
      return ctx.fail('Unsupported RTDB expression: standalone-only math.' + node.method);
    }
    if (node.method === 'size' && node.args.length === 0) {
      const rawRecv = ctx.emitValue(node.object, 'string', env);
      if (rawRecv.kind === 'emptyMap') return ctx.makeTerm('0', 'number', rawRecv.guards, { numVal: 0 });
      const recv = ctx.narrow(rawRecv, 'string');
      if (!recv) return ctx.fail('RTDB .size() requires a string receiver');
      ctx.features.add('string.length');
      return ctx.makeTerm('(' + recv.text + '.length)', 'number', recv.guards);
    }
    if (node.method === 'get' && node.args.length === 2) {
      return emitMapGet(ctx, node.object, node.args[0]!, node.args[1]!, env);
    }
    if ((node.method === 'hasAll' || node.method === 'hasOnly') && node.args.length === 1) {
      return ctx.emitBool(node, 'pos', env, EMPTY_KINDS, false);
    }
    ctx.tryCapture(() => ctx.emitValue(node.object, undefined, env));
    for (const arg of node.args) ctx.tryCapture(() => ctx.emitValue(arg, undefined, env));
    return ctx.fail('Unsupported RTDB method call: ' + node.method);
  }
  if (node.type === 'binaryOp') {
    ctx.features.add(node.op);
    if (['&&', '||', '==', '!=', '<', '<=', '>', '>='].includes(node.op)) {
      return ctx.emitBool(node, 'pos', env, EMPTY_KINDS, false);
    }
    if (node.op === '+' || node.op === '-' || node.op === '*' || node.op === '%') {
      const hintKind = node.op === '+'
        ? (expectedKind ?? inferLiteralKind(node.left) ?? inferLiteralKind(node.right))
        : 'number';
      const rawLeft = ctx.tryCapture(() => ctx.emitValue(node.left, hintKind, env));
      const rawRight = ctx.tryCapture(() => ctx.emitValue(node.right, hintKind, env));
      if (!rawLeft || !rawRight) throw new RecordedProblemError('');
      if (node.op === '+' && (rawLeft.kind === 'string' || rawRight.kind === 'string')) {
        const l = ctx.narrow(rawLeft, 'string') ?? ctx.narrow(ctx.emitValue(node.left, 'string', env), 'string');
        const r = ctx.narrow(rawRight, 'string') ?? ctx.narrow(ctx.emitValue(node.right, 'string', env), 'string');
        if (!l || !r) return ctx.fail('RTDB + cannot mix string and non-string');
        return ctx.makeTerm('(' + l.text + ' + ' + r.text + ')', 'string', mergeGuards(l.guards, r.guards));
      }
      const l = ctx.narrow(rawLeft, 'number') ?? ctx.narrow(ctx.emitValue(node.left, 'number', env), 'number');
      const r = ctx.narrow(rawRight, 'number') ?? ctx.narrow(ctx.emitValue(node.right, 'number', env), 'number');
      if (!l || !r) return ctx.fail('Unsupported RTDB arithmetic operands for ' + node.op);
      if (node.op === '%') {
        if (nonZeroConstantNumber(node.right) === undefined) {
          return ctx.fail('RTDB % requires a non-zero constant divisor');
        }
        return ctx.makeTerm('(' + l.text + ' % ' + r.text + ')', 'number', mergeGuards(l.guards, r.guards, arithGuards(l)));
      }
      const exprText = '(' + l.text + ' ' + node.op + ' ' + r.text + ')';
      const arith = { op: node.op, a: l, b: r } as const;
      const rawNumVal = l.numVal !== undefined && r.numVal !== undefined
        ? (node.op === '+' ? l.numVal + r.numVal : node.op === '-' ? l.numVal - r.numVal : l.numVal * r.numVal)
        : undefined;
      return ctx.makeTerm(exprText, 'number', mergeGuards(l.guards, r.guards), { arith, numVal: rawNumVal });
    }
    ctx.tryCapture(() => ctx.emitValue(node.left, undefined, env));
    ctx.tryCapture(() => ctx.emitValue(node.right, undefined, env));
    return ctx.fail('Unsupported RTDB binary operator: ' + node.op);
  }
  if (node.type === 'isExpr' || node.type === 'inExpr') return ctx.emitBool(node, 'pos', env, EMPTY_KINDS, false);
  if (node.type === 'ternary') {
    ctx.features.add('conditional');
    const rawYes = ctx.tryCapture(() => ctx.emitValue(node.consequent, expectedKind, env));
    const rawNo = ctx.tryCapture(() => ctx.emitValue(node.alternate, expectedKind, env));
    if (!rawYes || !rawNo) {
      ctx.tryCapture(() => ctx.emitBool(node.condition, 'pos', env, EMPTY_KINDS, false));
      throw new RecordedProblemError('');
    }
    let yes = rawYes;
    let no = rawNo;
    if (yes.kind === 'boolean' && no.kind === 'boolean') return ctx.emitBool(node, 'pos', env, EMPTY_KINDS, false);
    const snapTern = emitSnapshotTernary(ctx, node, yes, no, env);
    if (snapTern) return snapTern;
    const condPos = ctx.emitBool(node.condition, 'pos', env, EMPTY_KINDS, false);
    const condNeg = ctx.emitBool(node.condition, 'neg', env, EMPTY_KINDS, false);
    if (yes.kind === 'unknown' && (no.kind === 'number' || no.kind === 'string')) {
      yes = ctx.emitValue(node.consequent, no.kind, env);
    } else if (no.kind === 'unknown' && (yes.kind === 'number' || yes.kind === 'string')) {
      no = ctx.emitValue(node.alternate, yes.kind, env);
    }
    if (yes.kind !== no.kind || (yes.kind !== 'number' && yes.kind !== 'string')) {
      return ctx.fail('Unsupported RTDB ternary value types');
    }
    const pureCond = Boolean(
      condPos.pureWhenGuarded && condNeg.pureWhenGuarded && sameGuards(condPos.guards, condNeg.guards),
    );
    const condTest = pureCond ? condPos.text : withGuards(condPos);
    const condGuards = pureCond ? condPos.guards : ['(' + condTest + ' || ' + withGuards(condNeg) + ')'];
    const branchGuard = sameGuards(yes.guards, no.guards)
      ? yes.guards
      : ['(' + condTest + ' ? ' + (yes.guards.length ? guardPrefix(yes.guards) : 'true') + ' : ' + (no.guards.length ? guardPrefix(no.guards) : 'true') + ')'];
    return ctx.makeTerm(
      '(' + condTest + ' ? ' + yes.text + ' : ' + no.text + ')',
      yes.kind,
      mergeGuards(condGuards, branchGuard),
      yes.kind === 'number' ? { arith: { op: '?:', a: yes, b: no, cond: condTest } } : undefined,
    );
  }
  if (node.type === 'functionCall' && (node.name === 'with' || node.name === 'when')) {
    return ctx.fail(`Unsupported RTDB expression: standalone-only ${node.name}() cannot be lowered to RTDB rules`);
  }
  return ctx.fail('Unsupported RTDB expression: ' + node.type);
}
