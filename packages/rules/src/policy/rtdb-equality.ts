// Sound dual-polarity equality helpers for RTDB lowering (snapshots, nullable `.get`, auth.uid, auth.token).
// Preserves strict Kleene semantics, missing-vs-null distinction, and fail-closed map equality.
import {
  arithGuards,
  isAlwaysMap,
  isNullableSnap,
  mergeGuards,
  scalarGuard,
  snapAbsent,
  snapActive,
  snapExists,
  snapHasChildren,
  type Polarity,
  type RtdbTerm,
  type ValueKind,
} from './rtdb-expr-helpers.js';

export const AUTH_UID_PRESENT = '(auth != null && auth.uid != null)';
export const AUTH_UID_ABSENT = '(auth == null || auth.uid == null)';

export type MakeTermFn = (
  text: string,
  kind: ValueKind,
  guards?: readonly string[],
  extra?: Omit<RtdbTerm, 'text' | 'kind' | 'guards'>,
) => RtdbTerm;

export type NarrowFn = (term: RtdbTerm, kind: 'number' | 'string' | 'boolean') => RtdbTerm | undefined;

export function emitNullEq(
  other: RtdbTerm,
  effectivePol: Polarity,
  makeTerm: MakeTermFn,
  fail: (msg: string) => never,
  nullGuards: readonly string[] = [],
): RtdbTerm {
  const g = mergeGuards(nullGuards, other.guards);
  if (other.kind === 'null') return makeTerm(String(effectivePol === 'pos'), 'boolean', g, { pureWhenGuarded: true });
  if (isAlwaysMap(other) || other.fallback === 'absentEmptyMap') {
    return makeTerm(String(effectivePol === 'neg'), 'boolean', g, { pureWhenGuarded: true });
  }
  if (other.kind === 'authObj') {
    return makeTerm(effectivePol === 'pos' ? '(auth == null)' : '(auth != null)', 'boolean', g, { pureWhenGuarded: true });
  }
  if (other.kind === 'authUid') {
    return makeTerm(effectivePol === 'pos' ? AUTH_UID_ABSENT : AUTH_UID_PRESENT, 'boolean', g, { pureWhenGuarded: true });
  }
  if (other.kind === 'authClaim') {
    const text = effectivePol === 'pos'
      ? `(auth == null || (${other.text} == null))`
      : `(auth != null && (${other.text} != null))`;
    return makeTerm(text, 'boolean', g, { pureWhenGuarded: true });
  }
  if (other.snapshotNode && !other.typedLeaf) {
    if (effectivePol === 'neg') {
      return makeTerm(snapExists(other), 'boolean', g, { pureWhenGuarded: isNullableSnap(other) });
    }
    if (!isNullableSnap(other)) {
      fail('Null equality on child snapshot cannot distinguish missing key from null');
    }
    return makeTerm(snapAbsent(other), 'boolean', g, { pureWhenGuarded: true });
  }
  if (other.kind === 'stringList') fail('Unsupported RTDB equality between null and listLiteral');
  return makeTerm(
    String(effectivePol === 'neg'),
    'boolean',
    mergeGuards(g, arithGuards(other)),
    { pureWhenGuarded: true },
  );
}

export function emitUntypedScalarEq(
  snap: RtdbTerm,
  scalar: RtdbTerm,
  effectivePol: Polarity,
  snapOnLeft: boolean,
  makeTerm: MakeTermFn,
  narrow: NarrowFn,
): RtdbTerm {
  if (snap.fallback === 'alwaysMap') {
    return makeTerm(
      String(effectivePol === 'neg'),
      'boolean',
      mergeGuards(snap.guards, scalar.guards, arithGuards(scalar)),
      { pureWhenGuarded: true },
    );
  }
  if (effectivePol === 'pos') {
    const typed = narrow(snap, scalar.kind as 'number' | 'string' | 'boolean')!;
    const text = snapOnLeft ? `(${typed.text} == ${scalar.text})` : `(${scalar.text} == ${typed.text})`;
    return makeTerm(text, 'boolean', mergeGuards(typed.guards, scalar.guards, arithGuards(scalar)), { pureWhenGuarded: true });
  }
  const snapVal = snap.snapshotNode! + '.val()';
  const neq = snapOnLeft ? `(${snapVal} != ${scalar.text})` : `(${scalar.text} != ${snapVal})`;
  if (isNullableSnap(snap) || snap.fallback === 'absentEmptyMap') {
    const text = snap.activeCond ? `(!${snap.activeCond} || ${neq})` : neq;
    return makeTerm(text, 'boolean', mergeGuards(snap.guards, scalar.guards, arithGuards(scalar)), { pureWhenGuarded: true });
  }
  return makeTerm(
    neq,
    'boolean',
    mergeGuards(snap.guards, [snapExists(snap)], scalar.guards, arithGuards(scalar)),
    { pureWhenGuarded: true },
  );
}

export function emitAuthUidEq(
  authTerm: RtdbTerm,
  other: RtdbTerm,
  effectivePol: Polarity,
  authOnLeft: boolean,
  makeTerm: MakeTermFn,
  fail: (msg: string) => never,
): RtdbTerm {
  const baseGuards = mergeGuards(authTerm.guards, other.guards);
  if (other.kind === 'authUid') {
    return makeTerm(String(effectivePol === 'pos'), 'boolean', baseGuards, { pureWhenGuarded: true });
  }
  if (other.kind === 'string') {
    const eq = authOnLeft ? `(auth.uid == ${other.text})` : `(${other.text} == auth.uid)`;
    const neq = authOnLeft ? `(auth.uid != ${other.text})` : `(${other.text} != auth.uid)`;
    const text = effectivePol === 'pos'
      ? `(${AUTH_UID_PRESENT} && ${eq})`
      : `(${AUTH_UID_ABSENT} || ${neq})`;
    return makeTerm(text, 'boolean', baseGuards, { pureWhenGuarded: true });
  }
  if (other.kind === 'number' || other.kind === 'boolean' || isAlwaysMap(other)) {
    return makeTerm(
      String(effectivePol === 'neg'),
      'boolean',
      mergeGuards(baseGuards, arithGuards(other)),
      { pureWhenGuarded: true },
    );
  }
  if (other.kind === 'authClaim') {
    const eq = authOnLeft ? `(auth.uid == ${other.text})` : `(${other.text} == auth.uid)`;
    const neq = authOnLeft ? `(auth.uid != ${other.text})` : `(${other.text} != auth.uid)`;
    const text = effectivePol === 'pos'
      ? `((${AUTH_UID_PRESENT} && ${eq}) || (${AUTH_UID_ABSENT} && (auth == null || (${other.text} == null))))`
      : `((${AUTH_UID_PRESENT} && ${neq}) || (${AUTH_UID_ABSENT} && auth != null && (${other.text} != null)))`;
    return makeTerm(text, 'boolean', baseGuards, { pureWhenGuarded: true });
  }
  if (other.kind === 'unknown' && other.snapshotNode) {
    const n = other.snapshotNode;
    const eq = authOnLeft ? `(auth.uid == ${n}.val())` : `(${n}.val() == auth.uid)`;
    const neq = authOnLeft ? `(auth.uid != ${n}.val())` : `(${n}.val() != auth.uid)`;
    const isStr = snapActive(other, `${n}.isString()`);
    if (isNullableSnap(other)) {
      if (effectivePol === 'pos') {
        return makeTerm(
          `((${AUTH_UID_PRESENT} && ${isStr} && ${eq}) || (${AUTH_UID_ABSENT} && ${snapAbsent(other)}))`,
          'boolean',
          baseGuards,
          { pureWhenGuarded: true },
        );
      }
      const snapNeq = other.activeCond ? `(!${other.activeCond} || ${neq})` : neq;
      return makeTerm(
        `((${AUTH_UID_PRESENT} && ${snapNeq}) || (${AUTH_UID_ABSENT} && ${snapExists(other)}))`,
        'boolean',
        baseGuards,
        { pureWhenGuarded: true },
      );
    }
    if (other.fallback === 'absentEmptyMap') {
      if (effectivePol === 'pos') {
        return makeTerm(eq, 'boolean', mergeGuards(baseGuards, [AUTH_UID_PRESENT, isStr]), { pureWhenGuarded: true });
      }
      const snapNeq = other.activeCond ? `(!${other.activeCond} || ${neq})` : neq;
      return makeTerm(`(${AUTH_UID_ABSENT} || ${snapNeq})`, 'boolean', baseGuards, { pureWhenGuarded: true });
    }
    if (effectivePol === 'pos') {
      return makeTerm(eq, 'boolean', mergeGuards(baseGuards, [AUTH_UID_PRESENT, isStr]), { pureWhenGuarded: true });
    }
    return makeTerm(
      `(${AUTH_UID_ABSENT} || ${neq})`,
      'boolean',
      mergeGuards(baseGuards, [snapExists(other)]),
      { pureWhenGuarded: true },
    );
  }
  fail('Unsupported RTDB equality between auth.uid and ' + other.kind);
}

export function emitAuthClaimEq(
  claim: RtdbTerm,
  other: RtdbTerm,
  effectivePol: Polarity,
  claimOnLeft: boolean,
  makeTerm: MakeTermFn,
  fail: (msg: string) => never,
): RtdbTerm {
  const c = claim.text;
  if (other.kind === 'number' || other.kind === 'string' || other.kind === 'boolean') {
    const eq = claimOnLeft ? `(${c} == ${other.text})` : `(${other.text} == ${c})`;
    const neq = claimOnLeft ? `(${c} != ${other.text})` : `(${other.text} != ${c})`;
    const text = effectivePol === 'pos'
      ? `(auth != null && ${eq})`
      : `(auth == null || ${neq})`;
    return makeTerm(text, 'boolean', mergeGuards(claim.guards, other.guards, arithGuards(other)), { pureWhenGuarded: true });
  }
  if (other.kind === 'unknown' && other.snapshotNode && other.fallback !== 'alwaysMap' && other.fallback !== 'absentEmptyMap') {
    const n = other.snapshotNode;
    const eq = claimOnLeft ? `(${c} == ${n}.val())` : `(${n}.val() == ${c})`;
    const neq = claimOnLeft ? `(${c} != ${n}.val())` : `(${n}.val() != ${c})`;
    const sc = snapActive(other, scalarGuard(n));
    const cAbsent = `(auth == null || (${c} == null))`;
    const cPresent = `(auth != null && (${c} != null))`;
    if (effectivePol === 'pos') {
      if (isNullableSnap(other)) {
        return makeTerm(
          `((${cAbsent} && ${snapAbsent(other)}) || (${cPresent} && ${sc} && ${eq}))`,
          'boolean',
          mergeGuards(claim.guards, other.guards),
          { pureWhenGuarded: true },
        );
      }
      return makeTerm(eq, 'boolean', mergeGuards(claim.guards, other.guards, [cPresent, sc]), { pureWhenGuarded: true });
    }
    if (isNullableSnap(other)) {
      return makeTerm(
        `((${cAbsent} && ${snapExists(other)}) || (${cPresent} && ${snapAbsent(other)}) || (${cPresent} && ${sc} && ${neq}))`,
        'boolean',
        mergeGuards(claim.guards, other.guards),
        { pureWhenGuarded: true },
      );
    }
    return makeTerm(
      `((${cAbsent} && ${snapExists(other)}) || (${cPresent} && ${sc} && ${neq}))`,
      'boolean',
      mergeGuards(claim.guards, other.guards),
      { pureWhenGuarded: true },
    );
  }
  fail('Unsupported RTDB equality between auth.token claim and ' + other.kind);
}

export function emitSnapPairEq(
  lhs: RtdbTerm,
  rhs: RtdbTerm,
  effectivePol: Polarity,
  makeTerm: MakeTermFn,
  fail: (msg: string) => never,
): RtdbTerm {
  if (lhs.fallback === 'alwaysMap' || lhs.fallback === 'absentEmptyMap' || rhs.fallback === 'alwaysMap' || rhs.fallback === 'absentEmptyMap') {
    fail('Unsupported RTDB map equality');
  }
  const ln = lhs.snapshotNode!;
  const rn = rhs.snapshotNode!;
  const lNull = isNullableSnap(lhs);
  const rNull = isNullableSnap(rhs);
  const lSc = snapActive(lhs, scalarGuard(ln));
  const rSc = snapActive(rhs, scalarGuard(rn));
  const baseGuards = mergeGuards(lhs.guards, rhs.guards);
  const cmpOp = effectivePol === 'pos' ? '==' : '!=';
  if (!lNull && !rNull) {
    return makeTerm(`(${ln}.val() ${cmpOp} ${rn}.val())`, 'boolean', mergeGuards(baseGuards, [lSc, rSc]), { pureWhenGuarded: true });
  }
  if (effectivePol === 'pos') {
    if (lNull && rNull) {
      return makeTerm(
        `((${snapAbsent(lhs)} && ${snapAbsent(rhs)}) || (${lSc} && ${rSc} && (${ln}.val() == ${rn}.val())))`,
        'boolean',
        baseGuards,
      );
    }
    return makeTerm(`(${ln}.val() == ${rn}.val())`, 'boolean', mergeGuards(baseGuards, [lSc, rSc]));
  }
  const parts: string[] = [];
  if (lNull) parts.push(`(${snapAbsent(lhs)} && ${snapExists(rhs)})`);
  if (rNull) parts.push(`(${snapExists(lhs)} && ${snapAbsent(rhs)})`);
  parts.push(`(${lSc} && ${rSc} && (${ln}.val() != ${rn}.val()))`);
  parts.push(`(${lSc} && ${snapHasChildren(rhs)})`);
  parts.push(`(${snapHasChildren(lhs)} && ${rSc})`);
  return makeTerm(`(${parts.join(' || ')})`, 'boolean', baseGuards);
}
