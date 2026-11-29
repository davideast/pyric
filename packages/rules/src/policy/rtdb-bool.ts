// Dual-polarity Kleene boolean lowering for RTDB policy expressions.
// Supports inExpr, isExpr (including fail-closed `is map`), keys().hasAll/hasOnly,
// non-empty map size checks, ordering, equality, and multi-diagnostic traversal.
import type { Expression } from '../grammar/FirestoreAST.js';
import { field } from './firestore.js';
import {
  appendStaticChild,
  isSafeRtdbChildKey,
  safeDynamicChildKeyGuard,
} from './rtdb-bindings.js';
import {
  AUTH_UID_ABSENT,
  AUTH_UID_PRESENT,
  emitAuthClaimEq,
  emitAuthUidEq,
  emitNullEq,
  emitSnapPairEq,
  emitUntypedScalarEq,
} from './rtdb-equality.js';
import {
  EmissionLimitError,
  RecordedProblemError,
  arithGuards,
  collectKnownKinds,
  filterUnsubsumedGuards,
  flip,
  inferLiteralKind,
  integerCheck,
  isAlwaysMap,
  isDefinitelyBoolean,
  isNewDataNullCheck,
  isNullableSnap,
  matchNonEmptySizeCheck,
  mergeGuards,
  negateCmp,
  snapAbsent,
  snapActive,
  snapExists,
  snapHasChildren,
  snapIsMap,
  withGuards,
  type LetEntry,
  type Polarity,
  type RtdbTerm,
} from './rtdb-expr-helpers.js';
import { EMPTY_KINDS, extractRtdbKeyList, type KnownKinds, type RtdbLowerCtx } from './rtdb-value.js';

function emitInExpr(
  ctx: RtdbLowerCtx,
  node: Extract<Expression, { type: 'inExpr' }>,
  pol: Polarity,
  env: ReadonlyMap<string, LetEntry>,
): RtdbTerm {
  ctx.features.add('in');
  const litKey = node.element.type === 'literal' && typeof node.element.value === 'string'
    ? node.element.value
    : undefined;
  const elem = litKey !== undefined ? undefined : ctx.tryCapture(() => ctx.emitValue(node.element, 'string', env));
  const coll = ctx.tryCapture(() => ctx.emitValue(node.collection, undefined, env));
  if ((litKey === undefined && !elem) || !coll) throw new RecordedProblemError('');
  if (coll.kind === 'emptyMap') {
    if (litKey !== undefined) return ctx.makeTerm(String(pol === 'neg'), 'boolean', coll.guards, { pureWhenGuarded: true });
    const strKey = ctx.narrow(elem!, 'string');
    if (!strKey) return ctx.fail('Unsupported RTDB in key type');
    return ctx.makeTerm(String(pol === 'neg'), 'boolean', mergeGuards(coll.guards, strKey.guards), { pureWhenGuarded: true });
  }
  if (!coll.snapshotNode) return ctx.fail('Unsupported RTDB expression: inExpr requires a map snapshot');
  if ((coll.pathDepth ?? 0) + 1 > 32) return ctx.fail('RTDB snapshot path exceeds max depth (32)');
  const mapCheck = coll.fallback === 'alwaysMap' ? undefined : snapIsMap(coll);
  const pureIn = coll.fallback === 'alwaysMap';
  if (litKey !== undefined) {
    if (!isSafeRtdbChildKey(litKey)) return ctx.fail('Unsupported RTDB key in inExpr: ' + JSON.stringify(litKey));
    const childExists = snapActive(coll, appendStaticChild(coll.snapshotNode, litKey) + '.exists()');
    if (pol === 'pos') return ctx.makeTerm(childExists, 'boolean', coll.guards, { pureWhenGuarded: pureIn });
    const negText = mapCheck ? `(${mapCheck} && !${childExists})` : `(!${childExists})`;
    return ctx.makeTerm(negText, 'boolean', coll.guards, { pureWhenGuarded: pureIn });
  }
  const strKey = ctx.narrow(elem!, 'string');
  if (!strKey) return ctx.fail('Unsupported RTDB dynamic inExpr key: expected string');
  const keyGuard = safeDynamicChildKeyGuard(strKey.text);
  const childExists = snapActive(coll, `${coll.snapshotNode}.child(${strKey.text}).exists()`);
  // Keep `keyGuard` in `guards` so invalid/traversal keys fail closed under both polarities.
  const g = mergeGuards(coll.guards, strKey.guards, [keyGuard]);
  if (pol === 'pos') return ctx.makeTerm(childExists, 'boolean', g, { pureWhenGuarded: pureIn });
  const negText = mapCheck ? `(${mapCheck} && !${childExists})` : `(!${childExists})`;
  return ctx.makeTerm(negText, 'boolean', g, { pureWhenGuarded: pureIn });
}

function emitKeysCheck(
  ctx: RtdbLowerCtx,
  node: Extract<Expression, { type: 'methodCall' }>,
  pol: Polarity,
  env: ReadonlyMap<string, LetEntry>,
  uncond: boolean,
): RtdbTerm {
  const obj = node.object;
  if (obj.type !== 'methodCall' || obj.method !== 'keys' || obj.args.length !== 0) {
    return ctx.fail('Unsupported RTDB method call: ' + node.method);
  }
  const recv = ctx.tryCapture(() => ctx.emitValue(obj.object, undefined, env));
  const keys = ctx.tryCapture(() => extractRtdbKeyList(ctx, node.args[0]!, env, node.method));
  if (!recv || !keys) throw new RecordedProblemError('');
  if (node.method === 'hasAll') {
    ctx.features.add('keys.hasAll');
    if (recv.kind === 'emptyMap') {
      const holds = keys.length === 0;
      return ctx.makeTerm(String(pol === 'pos' ? holds : !holds), 'boolean', recv.guards, { pureWhenGuarded: true });
    }
    if (!recv.snapshotNode) return ctx.fail('RTDB keys().hasAll() requires a map snapshot');
    const mapGuard = recv.fallback === 'alwaysMap' ? undefined : snapIsMap(recv);
    const pureAll = recv.fallback === 'alwaysMap';
    if (keys.length === 0) {
      if (pol === 'pos') return ctx.makeTerm(mapGuard ?? 'true', 'boolean', recv.guards, { pureWhenGuarded: pureAll });
      return ctx.makeTerm('false', 'boolean', recv.guards, { pureWhenGuarded: pureAll });
    }
    if ((recv.pathDepth ?? 0) + 1 > 32) return ctx.fail('RTDB snapshot path exceeds max depth (32)');
    const check = snapActive(recv, `${recv.snapshotNode}.hasChildren(${JSON.stringify(keys)})`);
    if (pol === 'pos') return ctx.makeTerm(check, 'boolean', recv.guards, { pureWhenGuarded: pureAll });
    const negText = mapGuard ? `(${mapGuard} && !${check})` : `(!${check})`;
    return ctx.makeTerm(negText, 'boolean', recv.guards, { pureWhenGuarded: pureAll });
  }
  ctx.features.add('keys.hasOnly');
  const staticPath = recv.staticNewDataPath;
  if (
    pol !== 'pos' || !uncond || staticPath === undefined || recv.activeCond ||
    recv.fallback === 'alwaysMap' || recv.fallback === 'absentEmptyMap'
  ) {
    return ctx.fail('Unsupported RTDB keys().hasOnly(): must be an unconditional positive constraint on newData');
  }
  if ((recv.pathDepth ?? staticPath.length) + 1 > 32) {
    return ctx.fail('RTDB snapshot path exceeds max depth (32)');
  }
  ctx.recordClosedSchema(staticPath, keys);
  if (!ctx.allowClosedSchema) {
    const loc = staticPath.length ? '/' + staticPath.join('/') : '/';
    return ctx.fail('Unsupported RTDB keys().hasOnly() requires companion $other: false rule at ' + loc);
  }
  return ctx.makeTerm(`${recv.snapshotNode!}.hasChildren()`, 'boolean', recv.guards, { pureWhenGuarded: true });
}

function emitIsExpr(
  ctx: RtdbLowerCtx,
  node: Extract<Expression, { type: 'isExpr' }>,
  pol: Polarity,
  env: ReadonlyMap<string, LetEntry>,
): RtdbTerm {
  ctx.features.add('is ' + node.typeName);
  const inner = ctx.emitValue(node.value, undefined, env);
  if (isAlwaysMap(inner)) {
    if (node.typeName === 'map') return ctx.makeTerm(String(pol === 'pos'), 'boolean', inner.guards, { pureWhenGuarded: true });
    if (['int', 'number', 'string', 'bool', 'null'].includes(node.typeName)) {
      return ctx.makeTerm(String(pol === 'neg'), 'boolean', inner.guards, { pureWhenGuarded: true });
    }
    return ctx.fail('Unsupported RTDB type test: is ' + node.typeName);
  }
  if (inner.kind === 'authObj') {
    if (node.typeName === 'map') return ctx.makeTerm(pol === 'pos' ? '(auth != null)' : '(auth == null)', 'boolean', inner.guards, { pureWhenGuarded: true });
    if (node.typeName === 'null') return ctx.makeTerm(pol === 'pos' ? '(auth == null)' : '(auth != null)', 'boolean', inner.guards, { pureWhenGuarded: true });
    return ctx.fail('Unsupported RTDB type test: is ' + node.typeName);
  }
  if (inner.kind === 'authUid') {
    if (node.typeName === 'string') return ctx.makeTerm(pol === 'pos' ? AUTH_UID_PRESENT : AUTH_UID_ABSENT, 'boolean', inner.guards, { pureWhenGuarded: true });
    if (node.typeName === 'null') return ctx.makeTerm(pol === 'pos' ? AUTH_UID_ABSENT : AUTH_UID_PRESENT, 'boolean', inner.guards, { pureWhenGuarded: true });
    if (['int', 'number', 'bool', 'map'].includes(node.typeName)) {
      return ctx.makeTerm(String(pol === 'neg'), 'boolean', inner.guards, { pureWhenGuarded: true });
    }
    return ctx.fail('Unsupported RTDB type test: is ' + node.typeName);
  }
  if (inner.kind === 'authClaim') {
    if (node.typeName === 'bool') {
      const text = pol === 'pos'
        ? `(auth != null && ((${inner.text} == true) || (${inner.text} == false)))`
        : `(auth == null || ((${inner.text} != true) && (${inner.text} != false)))`;
      return ctx.makeTerm(text, 'boolean', inner.guards, { pureWhenGuarded: true });
    }
    if (node.typeName === 'null') {
      const text = pol === 'pos' ? `(auth == null || (${inner.text} == null))` : `(auth != null && (${inner.text} != null))`;
      return ctx.makeTerm(text, 'boolean', inner.guards, { pureWhenGuarded: true });
    }
    return ctx.fail('Unsupported RTDB type test on auth.token claim: is ' + node.typeName);
  }
  if (inner.snapshotNode) {
    const n = inner.snapshotNode;
    const nullable = isNullableSnap(inner);
    const isAbsentMap = inner.fallback === 'absentEmptyMap';
    const totalLeaf = nullable || isAbsentMap;
    if (node.typeName === 'map') {
      const pred = snapIsMap(inner);
      if (pol === 'pos') return ctx.makeTerm(pred, 'boolean', inner.guards, { pureWhenGuarded: totalLeaf });
      if (totalLeaf) return ctx.makeTerm('(!' + pred + ')', 'boolean', inner.guards, { pureWhenGuarded: true });
      // On a non-nullable child snapshot, require existence so missing keys (and null/empty) fail closed.
      return ctx.makeTerm(`(${snapExists(inner)} && !${pred})`, 'boolean', inner.guards);
    }
    if (node.typeName === 'int' || node.typeName === 'number' || node.typeName === 'string' || node.typeName === 'bool') {
      const base = node.typeName === 'int' ? integerCheck(n)
        : n + (node.typeName === 'number' ? '.isNumber()' : node.typeName === 'string' ? '.isString()' : '.isBoolean()');
      const pred = snapActive(inner, base);
      if (pol === 'pos') return ctx.makeTerm(pred, 'boolean', inner.guards, { pureWhenGuarded: totalLeaf });
      if (!totalLeaf) return ctx.fail('Negated is ' + node.typeName + ' on child snapshot is unsound for missing vs null');
      return ctx.makeTerm('(!' + pred + ')', 'boolean', inner.guards, { pureWhenGuarded: true });
    }
    if (node.typeName === 'null') {
      if (isAbsentMap) return ctx.makeTerm(String(pol === 'neg'), 'boolean', inner.guards, { pureWhenGuarded: true });
      if (!nullable) return ctx.fail('is null on child snapshot cannot distinguish missing key from null');
      return ctx.makeTerm(pol === 'pos' ? snapAbsent(inner) : snapExists(inner), 'boolean', inner.guards, { pureWhenGuarded: true });
    }
    return ctx.fail('Unsupported RTDB type test: is ' + node.typeName);
  }
  const mapped = node.typeName === 'bool' ? 'boolean' : node.typeName;
  // Boolean expressions may error; check definedness rather than emitting a constant true.
  if (inner.kind === mapped && mapped === 'boolean') {
    if (node.value.type === 'literal') return ctx.makeTerm(String(pol === 'pos'), 'boolean', [], { pureWhenGuarded: true });
    if (pol === 'neg') return ctx.makeTerm('false', 'boolean');
    const p = withGuards(ctx.emitBool(node.value, 'pos', env, EMPTY_KINDS, false));
    const n = withGuards(ctx.emitBool(node.value, 'neg', env, EMPTY_KINDS, false));
    return ctx.makeTerm(`(${p} || ${n})`, 'boolean');
  }
  if (inner.kind === mapped && (mapped === 'number' || mapped === 'string')) {
    return ctx.makeTerm(String(pol === 'pos'), 'boolean', mergeGuards(inner.guards, arithGuards(inner)), { pureWhenGuarded: true });
  }
  return ctx.fail('Unsupported RTDB type test: is ' + node.typeName);
}

function emitEquality(
  ctx: RtdbLowerCtx,
  node: Extract<Expression, { type: 'binaryOp' }>,
  pol: Polarity,
  env: ReadonlyMap<string, LetEntry>,
  knownKinds: KnownKinds,
): RtdbTerm {
  const effectivePol = node.op === '==' ? pol : flip(pol);
  const leftBool = isDefinitelyBoolean(node.left, env, ctx.defBoolCache);
  const rightBool = isDefinitelyBoolean(node.right, env, ctx.defBoolCache);
  const boolPair = (a: Expression, b: Expression) => {
    const lp = ctx.tryCapture(() => ctx.emitBool(a, 'pos', env, EMPTY_KINDS, false));
    const rp = ctx.tryCapture(() => ctx.emitBool(b, 'pos', env, EMPTY_KINDS, false));
    if (!lp || !rp) throw new RecordedProblemError('');
    const ln = withGuards(ctx.emitBool(a, 'neg', env, EMPTY_KINDS, false));
    const rn = withGuards(ctx.emitBool(b, 'neg', env, EMPTY_KINDS, false));
    const lps = withGuards(lp);
    const rps = withGuards(rp);
    return ctx.makeTerm(
      effectivePol === 'pos' ? `((${lps} && ${rps}) || (${ln} && ${rn}))` : `((${lps} && ${rn}) || (${ln} && ${rps}))`,
      'boolean',
    );
  };
  const boolOther = (bNode: Expression, other: RtdbTerm) => {
    if (
      other.kind === 'null' || isAlwaysMap(other) ||
      other.kind === 'authUid' || other.kind === 'authObj'
    ) {
      if (bNode.type === 'literal') return ctx.makeTerm(String(effectivePol === 'neg'), 'boolean', other.guards, { pureWhenGuarded: true });
      const bp = withGuards(ctx.emitBool(bNode, 'pos', env, EMPTY_KINDS, false));
      const bn = withGuards(ctx.emitBool(bNode, 'neg', env, EMPTY_KINDS, false));
      return ctx.makeTerm(effectivePol === 'pos' ? 'false' : `(${bp} || ${bn})`, 'boolean', other.guards);
    }
    const buildForLit = (lit: boolean): string => {
      if (other.kind === 'authClaim') {
        return effectivePol === 'pos' ? `(auth != null && (${other.text} == ${lit}))` : `(auth == null || (${other.text} != ${lit}))`;
      }
      const n = other.snapshotNode!;
      const strict = other.kind === 'boolean' || effectivePol === 'pos';
      if (strict) {
        const want = effectivePol === 'pos' ? lit : !lit;
        return `(${snapActive(other, `${n}.isBoolean()`)} && (${n}.val() == ${want}))`;
      }
      if (isNullableSnap(other) || other.fallback === 'absentEmptyMap') {
        return other.activeCond ? `(!${other.activeCond} || (${n}.val() != ${lit}))` : `(${n}.val() != ${lit})`;
      }
      return `(${snapExists(other)} && (${n}.val() != ${lit}))`;
    };
    if (bNode.type === 'literal' && typeof bNode.value === 'boolean') {
      const totalLit =
        other.kind === 'authClaim' ||
        isNullableSnap(other) ||
        other.fallback === 'absentEmptyMap' ||
        (other.kind === 'boolean' && Boolean(other.pureWhenGuarded) && Boolean(other.typedLeaf));
      return ctx.makeTerm(
        buildForLit(bNode.value),
        'boolean',
        other.guards,
        totalLit ? { pureWhenGuarded: true } : undefined,
      );
    }
    const bp = withGuards(ctx.emitBool(bNode, 'pos', env, EMPTY_KINDS, false));
    const bn = withGuards(ctx.emitBool(bNode, 'neg', env, EMPTY_KINDS, false));
    return ctx.makeTerm(`((${bp} && ${buildForLit(true)}) || (${bn} && ${buildForLit(false)}))`, 'boolean', other.guards);
  };
  if (leftBool && rightBool) {
    if (node.right.type === 'literal' && typeof node.right.value === 'boolean') {
      return ctx.emitBool(node.left, node.right.value ? effectivePol : flip(effectivePol), env, knownKinds, false);
    }
    if (node.left.type === 'literal' && typeof node.left.value === 'boolean') {
      return ctx.emitBool(node.right, node.left.value ? effectivePol : flip(effectivePol), env, knownKinds, false);
    }
    return boolPair(node.left, node.right);
  }
  const rawL = leftBool ? undefined : ctx.tryCapture(() => ctx.emitValue(node.left, undefined, env));
  const rawR = rightBool ? undefined : ctx.tryCapture(() => ctx.emitValue(node.right, undefined, env));
  if ((!leftBool && !rawL) || (!rightBool && !rawR)) {
    if (leftBool) ctx.tryCapture(() => ctx.emitBool(node.left, 'pos', env, EMPTY_KINDS, false));
    if (rightBool) ctx.tryCapture(() => ctx.emitBool(node.right, 'pos', env, EMPTY_KINDS, false));
    throw new RecordedProblemError('');
  }
  if (leftBool || rightBool) {
    const bNode = leftBool ? node.left : node.right;
    const other = leftBool ? rawR! : rawL!;
    if (other.kind === 'boolean' && !other.pureWhenGuarded) return boolPair(node.left, node.right);
    if (
      other.kind === 'null' || other.kind === 'authClaim' || other.kind === 'authUid' || other.kind === 'authObj' ||
      other.kind === 'emptyMap' || ((other.kind === 'boolean' || other.kind === 'unknown') && other.snapshotNode)
    ) {
      return boolOther(bNode, other);
    }
    return ctx.fail('Unsupported RTDB equality between boolean and ' + other.kind);
  }
  const lhs = rawL!;
  const rhs = rawR!;
  const lUnsafe = lhs.kind === 'boolean' && !lhs.pureWhenGuarded;
  const rUnsafe = rhs.kind === 'boolean' && !rhs.pureWhenGuarded;
  if (lhs.kind === 'null' || rhs.kind === 'null') {
    const nullSide = lhs.kind === 'null' ? lhs : rhs;
    const other = lhs.kind === 'null' ? rhs : lhs;
    if (other.kind === 'boolean' && !other.pureWhenGuarded) {
      if (effectivePol === 'pos') return ctx.makeTerm('false', 'boolean', nullSide.guards);
      const sub = lhs.kind === 'null' ? node.right : node.left;
      const p = withGuards(ctx.emitBool(sub, 'pos', env, EMPTY_KINDS, false));
      const n = withGuards(ctx.emitBool(sub, 'neg', env, EMPTY_KINDS, false));
      return ctx.makeTerm(`(${p} || ${n})`, 'boolean', nullSide.guards);
    }
    return emitNullEq(other, effectivePol, ctx.makeTerm, ctx.fail, nullSide.guards);
  }
  if ((lUnsafe && rhs.kind === 'boolean') || (rUnsafe && lhs.kind === 'boolean')) return boolPair(node.left, node.right);
  if (lUnsafe && rhs.kind === 'unknown' && rhs.snapshotNode) return boolOther(node.left, rhs);
  if (rUnsafe && lhs.kind === 'unknown' && lhs.snapshotNode) return boolOther(node.right, lhs);
  if (lUnsafe || rUnsafe) {
    const bNode = lUnsafe ? node.left : node.right;
    const other = lUnsafe ? rhs : lhs;
    if (
      other.kind === 'authClaim' || other.kind === 'authUid' ||
      other.kind === 'authObj' || other.kind === 'emptyMap'
    ) {
      return boolOther(bNode, other);
    }
    return ctx.fail('Unsupported RTDB equality between boolean and ' + other.kind);
  }
  if (lhs.kind === 'authUid') return emitAuthUidEq(lhs, rhs, effectivePol, true, ctx.makeTerm, ctx.fail);
  if (rhs.kind === 'authUid') return emitAuthUidEq(rhs, lhs, effectivePol, false, ctx.makeTerm, ctx.fail);
  if (lhs.kind === 'authClaim') return emitAuthClaimEq(lhs, rhs, effectivePol, true, ctx.makeTerm, ctx.fail);
  if (rhs.kind === 'authClaim') return emitAuthClaimEq(rhs, lhs, effectivePol, false, ctx.makeTerm, ctx.fail);
  if (lhs.kind === 'unknown' && lhs.snapshotNode && (rhs.kind === 'number' || rhs.kind === 'string' || rhs.kind === 'boolean')) {
    return emitUntypedScalarEq(lhs, rhs, effectivePol, true, ctx.makeTerm, ctx.narrow);
  }
  if (rhs.kind === 'unknown' && rhs.snapshotNode && (lhs.kind === 'number' || lhs.kind === 'string' || lhs.kind === 'boolean')) {
    return emitUntypedScalarEq(rhs, lhs, effectivePol, false, ctx.makeTerm, ctx.narrow);
  }
  if (lhs.kind === 'unknown' && rhs.kind === 'unknown' && lhs.snapshotNode && rhs.snapshotNode) {
    return emitSnapPairEq(lhs, rhs, effectivePol, ctx.makeTerm, ctx.fail);
  }
  const cmpOp = effectivePol === 'pos' ? '==' : '!=';
  if (lhs.kind === rhs.kind && (lhs.kind === 'number' || lhs.kind === 'string' || lhs.kind === 'boolean')) {
    return ctx.makeTerm(
      `(${lhs.text} ${cmpOp} ${rhs.text})`,
      'boolean',
      mergeGuards(lhs.guards, rhs.guards, arithGuards(lhs), arithGuards(rhs)),
      { pureWhenGuarded: true },
    );
  }
  return ctx.fail('Unsupported RTDB equality between ' + lhs.kind + ' and ' + rhs.kind);
}

export function emitRtdbBool(
  ctx: RtdbLowerCtx,
  node: Expression,
  pol: Polarity,
  env: ReadonlyMap<string, LetEntry>,
  knownKinds: KnownKinds,
  uncond: boolean,
): RtdbTerm {
  if (node.type === 'identifier') {
    const local = env.get(node.name);
    if (local) {
      ctx.usedLets.add(local);
      if (ctx.failedLets.has(local)) throw new RecordedProblemError('');
      const cacheKey = `${pol}:${uncond ? 'u' : 'c'}`;
      let cached = ctx.boolCache.get(local);
      if (!cached) { cached = new Map(); ctx.boolCache.set(local, cached); }
      const hit = cached.get(cacheKey);
      if (hit) return hit;
      try {
        const computed = ctx.emitBool(local.expr, pol, local.env, EMPTY_KINDS, uncond);
        cached.set(cacheKey, computed);
        return computed;
      } catch (error) {
        if (error instanceof EmissionLimitError) throw error;
        ctx.failedLets.add(local);
        if (error instanceof RecordedProblemError) throw error;
        return ctx.fail(error instanceof Error ? error.message : String(error));
      }
    }
  }
  if (node.type === 'literal' && typeof node.value === 'boolean') {
    return ctx.makeTerm(String(pol === 'pos' ? node.value : !node.value), 'boolean', [], { pureWhenGuarded: true });
  }
  if (node.type === 'unaryOp' && node.op === '!') {
    ctx.features.add('!');
    return ctx.emitBool(node.operand, flip(pol), env, EMPTY_KINDS, false);
  }
  if (node.type === 'binaryOp' && (node.op === '&&' || node.op === '||')) {
    ctx.features.add(node.op);
    const emitAnd = (node.op === '&&' && pol === 'pos') || (node.op === '||' && pol === 'neg');
    const isUnshadowedNewData = (p: string) => !env.has(p) && ctx.isNewDataRoot(p);
    const leftUncond = emitAnd ? uncond : (uncond && pol === 'pos' && isNewDataNullCheck(node.right, isUnshadowedNewData));
    const rightUncond = emitAnd ? uncond : (uncond && pol === 'pos' && isNewDataNullCheck(node.left, isUnshadowedNewData));
    const rightKinds = emitAnd && pol === 'pos' ? collectKnownKinds(node.left, knownKinds) : knownKinds;
    const lt = ctx.tryCapture(() => ctx.emitBool(node.left, pol, env, knownKinds, leftUncond));
    const rt = ctx.tryCapture(() => ctx.emitBool(node.right, pol, env, rightKinds, rightUncond));
    if (!lt || !rt) throw new RecordedProblemError('');
    if (emitAnd) {
      const ltStr = withGuards(lt);
      const rtGuards = filterUnsubsumedGuards(rt.guards, ltStr);
      const rtStr = rtGuards.length ? '(' + [...rtGuards, rt.text].join(' && ') + ')' : rt.text;
      const total = Boolean(lt.pureWhenGuarded && rt.pureWhenGuarded && !lt.guards.length && !rtGuards.length);
      return ctx.makeTerm('(' + ltStr + ' && ' + rtStr + ')', 'boolean', [], total ? { pureWhenGuarded: true } : undefined);
    }
    const total = Boolean(lt.pureWhenGuarded && rt.pureWhenGuarded && !lt.guards.length && !rt.guards.length);
    return ctx.makeTerm(
      '(' + withGuards(lt) + ' || ' + withGuards(rt) + ')',
      'boolean',
      [],
      total ? { pureWhenGuarded: true } : undefined,
    );
  }
  if (node.type === 'ternary') {
    ctx.features.add('conditional');
    const cp = ctx.tryCapture(() => ctx.emitBool(node.condition, 'pos', env, EMPTY_KINDS, false));
    const cn = cp ? ctx.tryCapture(() => ctx.emitBool(node.condition, 'neg', env, EMPTY_KINDS, false)) : undefined;
    const tr = ctx.tryCapture(() => ctx.emitBool(node.consequent, pol, env, EMPTY_KINDS, false));
    const fr = ctx.tryCapture(() => ctx.emitBool(node.alternate, pol, env, EMPTY_KINDS, false));
    if (!cp || !cn || !tr || !fr) throw new RecordedProblemError('');
    return ctx.makeTerm(`(${withGuards(cp)} ? ${withGuards(tr)} : (${withGuards(cn)} && ${withGuards(fr)}))`, 'boolean');
  }
  if (node.type === 'inExpr') return emitInExpr(ctx, node, pol, env);
  if (node.type === 'methodCall' && (node.method === 'hasAll' || node.method === 'hasOnly') && node.args.length === 1) {
    return emitKeysCheck(ctx, node, pol, env, uncond);
  }
  if (node.type === 'isExpr') return emitIsExpr(ctx, node, pol, env);
  if (node.type === 'binaryOp' && (node.op === '<' || node.op === '<=' || node.op === '>' || node.op === '>=')) {
    ctx.features.add(node.op);
    const sizeRecvNode = matchNonEmptySizeCheck(node.op, node.left, node.right);
    if (sizeRecvNode && pol === 'pos') {
      const recvPath = field(sizeRecvNode);
      const known = recvPath ? knownKinds.get(recvPath) : undefined;
      if (known === 'map') {
        const recv = ctx.emitValue(sizeRecvNode, undefined, env);
        if (recv.kind === 'emptyMap') return ctx.makeTerm('false', 'boolean', recv.guards, { pureWhenGuarded: true });
        if (recv.snapshotNode) return ctx.makeTerm(snapHasChildren(recv), 'boolean', recv.guards, { pureWhenGuarded: true });
      } else if (known !== 'string') {
        const recv = ctx.tryCapture(() => ctx.emitValue(sizeRecvNode, undefined, env));
        if (recv && recv.fallback === 'alwaysMap' && recv.snapshotNode) {
          return ctx.makeTerm(snapHasChildren(recv), 'boolean', recv.guards, { pureWhenGuarded: true });
        }
      }
    }
    const op = pol === 'pos' ? node.op : negateCmp(node.op);
    const hint = inferLiteralKind(node.left) ?? inferLiteralKind(node.right);
    const rawL = ctx.tryCapture(() => ctx.emitValue(node.left, hint === 'string' || hint === 'number' ? hint : undefined, env));
    const rawR = ctx.tryCapture(() => ctx.emitValue(node.right, hint === 'string' || hint === 'number' ? hint : undefined, env));
    if (!rawL || !rawR) throw new RecordedProblemError('');
    if (
      rawL.kind === 'unknown' && rawR.kind === 'unknown' && rawL.snapshotNode && rawR.snapshotNode &&
      rawL.fallback !== 'alwaysMap' && rawR.fallback !== 'alwaysMap'
    ) {
      const a = rawL.snapshotNode;
      const b = rawR.snapshotNode;
      const aNum = snapActive(rawL, `${a}.isNumber()`);
      const bNum = snapActive(rawR, `${b}.isNumber()`);
      const aStr = snapActive(rawL, `${a}.isString()`);
      const bStr = snapActive(rawR, `${b}.isString()`);
      return ctx.makeTerm(
        `((${aNum} && ${bNum} && (${a}.val() ${op} ${b}.val())) || (${aStr} && ${bStr} && (${a}.val() ${op} ${b}.val())))`,
        'boolean',
        mergeGuards(rawL.guards, rawR.guards),
      );
    }
    const targetKind = rawL.kind === 'string' || rawR.kind === 'string' ? 'string' : 'number';
    const l = ctx.narrow(rawL, targetKind);
    const r = ctx.narrow(rawR, targetKind);
    if (!l || !r) return ctx.fail('Unsupported RTDB ordering operands for ' + node.op);
    return ctx.makeTerm(
      '(' + l.text + ' ' + op + ' ' + r.text + ')',
      'boolean',
      mergeGuards(l.guards, r.guards, arithGuards(l), arithGuards(r)),
      { pureWhenGuarded: true },
    );
  }
  if (node.type === 'binaryOp' && (node.op === '==' || node.op === '!=')) {
    ctx.features.add(node.op);
    return emitEquality(ctx, node, pol, env, knownKinds);
  }
  const rawVal = ctx.emitValue(node, undefined, env);
  if (rawVal.kind === 'authClaim' && rawVal.claimType === 'boolean') {
    const want = pol === 'pos' ? 'true' : 'false';
    return ctx.makeTerm(`(auth != null && (${rawVal.text} == ${want}))`, 'boolean', rawVal.guards);
  }
  const value = ctx.narrow(rawVal, 'boolean');
  if (!value) return ctx.fail('RTDB validation requires a boolean result');
  if (pol === 'pos') return value;
  if (value.snapshotNode) {
    return ctx.makeTerm('(' + value.snapshotNode + '.val() == false)', 'boolean', value.guards, { pureWhenGuarded: true });
  }
  return ctx.makeTerm('(!' + value.text + ')', 'boolean', value.guards);
}
