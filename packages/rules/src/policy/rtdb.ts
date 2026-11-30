// Unified RTDB lowering target for pure policy functions and transitions.
// Unifies numeric predicates, exact safe-integer increments, validated environment
// and cross-path bindings (auth, now, wildcards, root.child, parent), optional and
// closed-object lowering, Kleene dual-polarity guards, and multi-diagnostic collection.
//
// Data-model contract (matches existing root `== null` lowering): predicates assume
// normalized RTDB persistence payloads where empty maps `{}` and `null` child entries
// are stripped on write and JSON arrays are stored as numeric-keyed maps ("0".."n").
import type { Expression, FunctionDef } from '../grammar/FirestoreAST.js';
import { parseRtdbExpressionTree, type RtdbExpressionTree } from '../rtdb/grammar/expression-tree.js';
import { validateExpression as validateRtdbExpression } from '../rtdb/grammar/validator.js';
import { isUninlinedRtdbFallbackExpr } from './expand-ir.js';
import {
  appendStaticChild,
  buildSnapshotNodeExpr,
  isSafeRtdbChildKey,
  normalizeRtdbBinding,
  parseSafeRtdbClaimPath,
  type NormalizedRtdbBinding,
  type RtdbBindings,
  type RtdbClosedSchema,
  type RtdbLeafType,
  type RtdbPlacementDescriptor,
  type RtdbRuleContext,
  type RtdbRuleOperation,
} from './rtdb-bindings.js';
import { emitRtdbBool } from './rtdb-bool.js';
import { AUTH_UID_PRESENT } from './rtdb-equality.js';
import {
  EmissionLimitError,
  RecordedProblemError,
  combineActiveConds,
  isNewDataNullCheck,
  mergeGuards,
  snapActive,
  withGuards,
  type LetEntry,
  type RtdbTerm,
  type ValueKind,
} from './rtdb-expr-helpers.js';
import { printSimplifiedRtdbTree } from './rtdb-simplify.js';
import { EMPTY_KINDS, emitRtdbValue, type RtdbLowerCtx } from './rtdb-value.js';

export {
  bindingUsesNewData,
  buildClosedSchemaRules,
  isSafeRtdbChildKey,
  isSafeRtdbWildcard,
  normalizeRtdbBinding,
  parseSafeRtdbClaimPath,
  safeDynamicChildKeyGuard,
  verifyRtdbClosedSchema,
  type RtdbAuthBinding,
  type RtdbAuthTokenBinding,
  type RtdbAuthUidBinding,
  type RtdbBinding,
  type RtdbBindings,
  type RtdbClosedSchema,
  type RtdbLeafType,
  type RtdbNowBinding,
  type RtdbPathSegment,
  type RtdbPlacementDescriptor,
  type RtdbRuleContext,
  type RtdbRuleOperation,
  type RtdbSnapshotBinding,
  type RtdbWildcardBinding,
} from './rtdb-bindings.js';

export interface LowerRtdbOptions {
  /** Default leaf type for snapshot reads lacking explicit type constraints. */
  defaultLeafType?: 'number' | 'any';
  /** Reject `before.*` not bound to `data` or `after.*` not bound to `newData`. */
  checkTiming?: boolean;
  /** Require `input.*` reads (e.g. projected from `derive`) not to bind to untrusted `newData`. */
  trustedInput?: boolean;
  /** Maximum emitted predicate length in characters. */
  maxLength?: number;
  /** RTDB rule context used for static validation (default `'validate'`). */
  context?: RtdbRuleContext;
  /**
   * Opt in to lowering unconditional positive `newData...keys().hasOnly([...])` into
   * companion `closedSchemas` metadata (`$other: { '.validate': false }`).
   * Defaults to `false` so single-expression callers can never fail open without `$other: false`.
   * Soundness contract: Firebase RTDB evaluates child `.validate` rules only on touched
   * paths, so a sparse `update()` does not re-validate untouched pre-existing legacy sibling
   * keys; soundness matches standalone policies for full-object writes or when existing data
   * already satisfies the closed schema.
   */
  allowClosedSchema?: boolean;
}

export interface LowerRtdbResult {
  inputs: string[];
  features: string[];
  problems: string[];
  predicate?: string;
  /** `$wildcard` path variables referenced by the lowered predicate. */
  pathVariables?: string[];
  /** Companion `$other: { '.validate': false }` closed-schema descriptors discovered for `hasOnly(...)`. */
  closedSchemas?: RtdbClosedSchema[];
  /** Placement guidance metadata for the lowered predicate. */
  placement?: RtdbPlacementDescriptor;
}

const DEFAULT_MAX_LENGTH = 16384;
const MAX_PROBLEMS = 32;

function hasDeleteBypassGuard(expr: Expression, isNewDataRoot: (path: string) => boolean): boolean {
  if (isNewDataNullCheck(expr, isNewDataRoot)) return true;
  if (expr.type === 'binaryOp' && expr.op === '||') {
    return hasDeleteBypassGuard(expr.left, isNewDataRoot) || hasDeleteBypassGuard(expr.right, isNewDataRoot);
  }
  return false;
}

export function lowerRtdbExpression(
  expr: Expression,
  bindings: RtdbBindings,
  options: LowerRtdbOptions = {},
  lets: readonly { name: string; value: Expression }[] = [],
): LowerRtdbResult {
  if (lets.length === 0 && isUninlinedRtdbFallbackExpr(expr)) {
    return {
      inputs: [],
      features: [],
      problems: ['Requires un-inlined let bindings (eager expansion exceeded inlining budget)'],
    };
  }
  const maxLength = options.maxLength ?? DEFAULT_MAX_LENGTH;
  const defaultLeafType = options.defaultLeafType ?? 'any';
  const checkTiming = options.checkTiming ?? false;
  const trustedInput = options.trustedInput ?? false;
  const context: RtdbRuleContext = options.context ?? 'validate';
  const allowClosedSchema = options.allowClosedSchema ?? false;
  const normalized = new Map<string, NormalizedRtdbBinding>();
  const problems = new Set<string>();
  const inputs = new Set<string>();
  const features = new Set<string>();
  const pathVars = new Set<string>();
  const closedSchemaMap = new Map<string, { path: string[]; allowed: Set<string> }>();
  let usedNewData = false;

  function recordProblem(msg: string): void {
    if (msg && problems.size < MAX_PROBLEMS) problems.add(msg);
  }
  function fail(msg: string): never {
    recordProblem(msg);
    throw new RecordedProblemError(msg);
  }
  function tryCapture<T>(fn: () => T): T | undefined {
    try {
      return fn();
    } catch (error) {
      if (error instanceof EmissionLimitError) throw error;
      if (error instanceof RecordedProblemError) return undefined;
      recordProblem(error instanceof Error ? error.message : String(error));
      return undefined;
    }
  }

  for (const [key, raw] of Object.entries(bindings)) {
    const parsed = normalizeRtdbBinding(raw);
    if (!parsed) recordProblem('Invalid RTDB snapshot binding for ' + key);
    else normalized.set(key, parsed);
  }

  const isNewDataRoot = (path: string): boolean => {
    const b = normalized.get(path);
    return Boolean(b && b.kind === 'snapshot' && b.snapshot === 'newData' && b.parentDepth === 0 && !b.segments.length);
  };

  function checkLength(text: string): string {
    if (text.length > maxLength) throw new EmissionLimitError();
    return text;
  }

  function makeTerm(
    text: string,
    kind: ValueKind,
    guards: readonly string[] = [],
    extra?: Omit<RtdbTerm, 'text' | 'kind' | 'guards'>,
  ): RtdbTerm {
    let total = checkLength(text).length;
    for (const g of guards) total += g.length + 4;
    if (total > maxLength) throw new EmissionLimitError();
    return { text, kind, guards, ...extra };
  }

  function makeClaimTerm(
    segments: readonly string[],
    claimType?: RtdbLeafType,
    extraGuards: readonly string[] = [],
  ): RtdbTerm {
    features.add('auth.token');
    return makeTerm('auth.token.' + segments.join('.'), 'authClaim', extraGuards, { claimType, pureWhenGuarded: true });
  }

  function stepMember(base: RtdbTerm, parts: readonly string[], label: string): RtdbTerm {
    if (base.kind === 'authObj') {
      if (parts.length === 1 && parts[0] === 'uid') {
        features.add('auth.uid');
        // Stepping `.uid` off `auth` fails in standalone CEL when `auth == null`.
        return makeTerm('auth.uid', 'authUid', mergeGuards(base.guards, ['(auth != null)']), { pureWhenGuarded: true });
      }
      if (parts.length >= 2 && parts[0] === 'token') {
        const claimSegs = parseSafeRtdbClaimPath(parts.slice(1).join('.'));
        if (claimSegs) {
          const claimExpr = 'auth.token.' + claimSegs.join('.');
          // Stepping `.token.<claim>` fails in standalone CEL when `auth == null` or claim is absent.
          const guards = mergeGuards(base.guards, ['(auth != null)', `(${claimExpr} != null)`]);
          return makeClaimTerm(claimSegs, undefined, guards);
        }
      }
      return fail('Unsupported RTDB auth member: ' + label);
    }
    if (!base.snapshotNode) return fail('Unsupported RTDB member access: ' + label);
    const nextDepth = (base.pathDepth ?? 0) + parts.length;
    if (nextDepth > 32) return fail('RTDB snapshot path exceeds max depth (32): ' + label);
    let nodeExpr = base.snapshotNode;
    const staticPath = base.staticNewDataPath ? [...base.staticNewDataPath] : undefined;
    for (const seg of parts) {
      if (!isSafeRtdbChildKey(seg)) return fail('Unsupported RTDB field ' + label);
      nodeExpr = appendStaticChild(nodeExpr, seg);
      if (staticPath) staticPath.push(seg);
    }
    return makeTerm(nodeExpr + '.val()', 'unknown', base.guards, {
      snapshotNode: nodeExpr,
      staticNewDataPath: staticPath,
      pathDepth: nextDepth,
      isRootBinding: false,
      activeCond: base.activeCond,
      typedLeaf: false,
    });
  }

  function resolveBinding(path: string): RtdbTerm {
    const exact = normalized.get(path);
    let binding = exact;
    let remaining: string[] = [];
    if (!exact) {
      const parts = path.split('.');
      for (let i = parts.length - 1; i >= 1; i--) {
        const found = normalized.get(parts.slice(0, i).join('.'));
        if (found) { binding = found; remaining = parts.slice(i); break; }
      }
    }
    if (!binding) return fail('Missing binding: ' + path);
    const rootIdent = path.split('.')[0];
    if (checkTiming && (rootIdent === 'before' || rootIdent === 'after')) {
      const expected = rootIdent === 'before' ? 'data' : 'newData';
      if (binding.kind !== 'snapshot' || binding.snapshot !== expected) {
        const actual = binding.kind === 'snapshot' ? binding.snapshot : binding.kind;
        return fail('Wrong snapshot: ' + path + ' bound to ' + actual);
      }
    }
    // Intentional: unlike strict `snapshot !== 'data'`, allows pre-write `root` and server/env bindings while blocking untrusted `newData`.
    if (trustedInput && rootIdent === 'input' && binding.kind === 'snapshot' && binding.snapshot === 'newData') {
      return fail(path + ' requires a trusted stored input bound to data');
    }
    if (binding.kind === 'now') {
      if (remaining.length) return fail('Unsupported RTDB member on now: ' + path);
      features.add('now');
      return makeTerm('now', 'number', [], { pureWhenGuarded: true });
    }
    if (binding.kind === 'wildcard') {
      if (remaining.length) return fail('Unsupported RTDB member on wildcard: ' + path);
      pathVars.add(binding.name);
      features.add('wildcard');
      return makeTerm(binding.name, 'string', [], { pureWhenGuarded: true });
    }
    if (binding.kind === 'auth.uid') {
      if (remaining.length) return fail('Unsupported RTDB member on auth.uid: ' + path);
      features.add('auth.uid');
      return makeTerm('auth.uid', 'authUid', [], { pureWhenGuarded: true });
    }
    if (binding.kind === 'auth.token') {
      if (remaining.length) {
        const nested = parseSafeRtdbClaimPath([...binding.segments, ...remaining].join('.'));
        if (!nested) return fail('Unsupported RTDB auth.token claim: ' + path);
        const claimExpr = 'auth.token.' + nested.join('.');
        return makeClaimTerm(nested, undefined, ['(auth != null)', `(${claimExpr} != null)`]);
      }
      return makeClaimTerm(binding.segments, binding.type);
    }
    if (binding.kind === 'auth') {
      features.add('auth');
      const authTerm = makeTerm('auth', 'authObj', [], { pureWhenGuarded: true });
      return remaining.length ? stepMember(authTerm, remaining, path) : authTerm;
    }
    if (binding.snapshot === 'newData') {
      if (context === 'read') return fail('newData binding is invalid in .read context: ' + path);
      usedNewData = true;
    }
    if (binding.snapshot === 'root') features.add('root');
    if (binding.parentDepth > 0) features.add('parent');
    if (!remaining.every((k) => isSafeRtdbChildKey(k))) return fail('Unsupported RTDB field ' + path);
    const depth = binding.segments.length + remaining.length;
    if (depth > 32) return fail('RTDB snapshot path exceeds max depth (32): ' + path);
    const built = buildSnapshotNodeExpr(binding.snapshot, binding.parentDepth, [...binding.segments, ...remaining], pathVars);
    const activeCond = combineActiveConds(built.activeConds);
    // Strict missing-vs-null rule: dotted bindings default non-root unless explicitly `nullable: true`.
    const explicitNullable = Boolean(exact) && binding.nullable === true;
    const isRootBinding = Boolean(exact) && (!path.includes('.') || explicitNullable);
    const hint = binding.type ?? defaultLeafType;
    if (!explicitNullable && (hint === 'number' || hint === 'string' || hint === 'boolean')) {
      const method = hint === 'number' ? '.isNumber()' : hint === 'string' ? '.isString()' : '.isBoolean()';
      const check = activeCond ? `(${activeCond} && ${built.nodeExpr}${method})` : built.nodeExpr + method;
      const text = hint === 'boolean' ? '(' + built.nodeExpr + '.val() == true)' : built.nodeExpr + '.val()';
      return makeTerm(text, hint, mergeGuards(built.guards, [check]), {
        snapshotNode: built.nodeExpr,
        staticNewDataPath: built.staticNewDataPath,
        pathDepth: depth,
        isRootBinding,
        activeCond,
        typedLeaf: true,
        preTypeGuards: built.guards,
        pureWhenGuarded: true,
      });
    }
    return makeTerm(built.nodeExpr + '.val()', 'unknown', built.guards, {
      snapshotNode: built.nodeExpr,
      staticNewDataPath: built.staticNewDataPath,
      pathDepth: depth,
      isRootBinding,
      activeCond,
      typedLeaf: false,
    });
  }

  function narrow(term: RtdbTerm, kind: 'number' | 'string' | 'boolean'): RtdbTerm | undefined {
    if (term.kind === kind) return term;
    if (term.kind === 'authUid' && kind === 'string') {
      return makeTerm('auth.uid', 'string', mergeGuards(term.guards, [AUTH_UID_PRESENT]), { pureWhenGuarded: true });
    }
    if (term.kind === 'authClaim' && kind === 'boolean' && term.claimType === 'boolean') {
      const isBool = `((${term.text} == true) || (${term.text} == false))`;
      return makeTerm(
        `(${term.text} == true)`,
        'boolean',
        mergeGuards(term.guards, ['(auth != null)', isBool]),
        { pureWhenGuarded: true },
      );
    }
    if (term.kind === 'unknown' && term.snapshotNode && term.fallback !== 'alwaysMap') {
      const method = kind === 'number' ? '.isNumber()' : kind === 'string' ? '.isString()' : '.isBoolean()';
      const check = snapActive(term, term.snapshotNode + method);
      const text = kind === 'boolean' ? '(' + term.snapshotNode + '.val() == true)' : term.snapshotNode + '.val()';
      return makeTerm(text, kind, mergeGuards(term.guards, [check]), {
        snapshotNode: term.snapshotNode,
        staticNewDataPath: term.staticNewDataPath,
        pathDepth: term.pathDepth,
        isRootBinding: term.isRootBinding,
        fallback: term.fallback,
        activeCond: term.activeCond,
        typedLeaf: true,
        preTypeGuards: term.preTypeGuards ?? term.guards,
        pureWhenGuarded: true,
      });
    }
    return undefined;
  }

  function recordClosedSchema(path: readonly string[], keys: readonly string[]): void {
    const key = path.join('/');
    const existing = closedSchemaMap.get(key);
    if (!existing) {
      closedSchemaMap.set(key, { path: [...path], allowed: new Set(keys) });
      return;
    }
    const next = new Set(keys);
    for (const k of [...existing.allowed]) if (!next.has(k)) existing.allowed.delete(k);
  }

  const ctx: RtdbLowerCtx = {
    inputs,
    features,
    usedLets: new Set<LetEntry>(),
    failedLets: new Set<LetEntry>(),
    boolCache: new Map<LetEntry, Map<string, RtdbTerm>>(),
    valueCache: new Map<LetEntry, Map<string, RtdbTerm>>(),
    defBoolCache: new Map<LetEntry, boolean>(),
    allowClosedSchema,
    isNewDataRoot,
    recordProblem,
    fail,
    tryCapture,
    makeTerm,
    resolveBinding,
    stepMember,
    narrow,
    recordClosedSchema,
    emitValue: (node, expectedKind, env) => emitRtdbValue(ctx, node, expectedKind, env),
    emitBool: (node, pol, env, knownKinds, uncond) => emitRtdbBool(ctx, node, pol, env, knownKinds, uncond),
  };

  const rootEnv = new Map<string, LetEntry>();
  const allLetEntries: LetEntry[] = [];
  for (const binding of lets) {
    const entry: LetEntry = { expr: binding.value, env: new Map(rootEnv) };
    allLetEntries.push(entry);
    rootEnv.set(binding.name, entry);
  }

  let predicate: string | undefined;
  try {
    const result = tryCapture(() => ctx.emitBool(expr, 'pos', rootEnv, EMPTY_KINDS, true));
    // Validate unused `let` bindings so unsupported ops/missing bindings are caught without hoisting guards.
    for (const entry of allLetEntries) {
      if (!ctx.usedLets.has(entry)) tryCapture(() => ctx.emitValue(entry.expr, undefined, entry.env));
    }
    if (result && !problems.size) {
      const rawCandidate = checkLength(withGuards(result));
      let candidate = rawCandidate;
      const parsed = parseRtdbExpressionTree(rawCandidate);
      if (!parsed.ok) {
        recordProblem('Generated RTDB predicate failed to parse: ' + parsed.message);
      } else {
        const simplified = printSimplifiedRtdbTree(parsed.tree);
        if (simplified.length <= rawCandidate.length) candidate = simplified;
        for (const err of validateRtdbExpression(candidate, context, [...pathVars])) {
          recordProblem('Generated RTDB predicate failed type check: ' + err.message);
        }
      }
      if (!problems.size) predicate = candidate;
    }
  } catch (error) {
    if (error instanceof EmissionLimitError) recordProblem(error.message);
    else if (!(error instanceof RecordedProblemError)) recordProblem(error instanceof Error ? error.message : String(error));
    predicate = undefined;
  }

  const closedSchemas: RtdbClosedSchema[] = [...closedSchemaMap.values()].map((entry) => ({
    path: entry.path,
    allowedKeys: [...entry.allowed],
  }));
  const enforcesDeletes = !hasDeleteBypassGuard(expr, (p) => !rootEnv.has(p) && isNewDataRoot(p));
  const allowedOperations: RtdbRuleOperation[] = [];
  if (!usedNewData && !closedSchemas.length) allowedOperations.push('.read');
  allowedOperations.push('.write');
  if (!enforcesDeletes) allowedOperations.push('.validate');

  return {
    inputs: [...inputs],
    features: [...features],
    problems: [...problems],
    predicate: problems.size ? undefined : predicate,
    ...(pathVars.size ? { pathVariables: [...pathVars] } : {}),
    ...(closedSchemas.length ? { closedSchemas } : {}),
    ...(predicate ? { placement: { allowedOperations, enforcesDeletes } } : {}),
  };
}

export function emitRtdbFunctionPredicate(fn: FunctionDef, bindings: RtdbBindings, defaultLeafType: 'number' | 'any' = 'number'): string {
  if (Object.keys(bindings).length !== fn.parameters.length ||
      fn.parameters.some((name) => !Object.hasOwn(bindings, name))) {
    throw new Error('RTDB parameter bindings must match');
  }
  const result = lowerRtdbExpression(fn.body, bindings, { defaultLeafType }, fn.lets);
  if (!result.predicate) throw new Error(result.problems.join('; ') || 'Unsupported RTDB expression');
  return result.predicate;
}

/** Strict conjunctive placement check: the policy must hold on EVERY branch (no || or ?: bypass). */
export function hasRequiredConjunct(expr: RtdbExpressionTree, wantedCanonical: string): boolean {
  if (JSON.stringify(expr) === wantedCanonical) return true;
  if (expr.type === 'binary' && expr.operator === '&&') {
    return hasRequiredConjunct(expr.left, wantedCanonical) || hasRequiredConjunct(expr.right, wantedCanonical);
  }
  return false;
}
