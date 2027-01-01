// Zero-config Policy IR shape, equality-group, delta, and literal-pool inference for fuzzing.
// Strictly isomorphic: pure ECMAScript, zero Node-only imports, zero zod imports.
import type { CheckedPolicyIR } from './check.js';
import { irChildren, irFieldPath, walkIR, type IRExpr, type IRLetBinding } from './ir.js';
import { FORBIDDEN_PATH_KEYS } from './prove-helpers.js';

export type InferredKind = 'string' | 'int' | 'float' | 'number' | 'boolean' | 'null' | 'array' | 'object';
type ScalarLiteral = string | number | boolean | null;
type ShapeScope = Map<string, InferredShape>;

export interface InferredShape {
  readonly id: number;
  kinds: Set<InferredKind>;
  fields: Map<string, InferredShape>;
  item?: InferredShape;
  maxItems?: number;
  sizeTargets: Set<number>;
  sized: boolean;
  nonEmpty: boolean;
  literals: Set<ScalarLiteral>;
  eqGroup?: number;
}

interface PathDeltaHint {
  target: string;
  source: string;
  delta: number;
}

export interface PolicyFuzzHints {
  transitionRoots: Record<'before' | 'after' | 'input', InferredShape>;
  functionParams: Map<string, InferredShape[]>;
  strings: string[];
  ints: number[];
  floats: number[];
  sizeDeltas: PathDeltaHint[];
  valueDeltas: PathDeltaHint[];
}

const STRING_METHODS = new Set(['lower', 'upper', 'trim', 'toUtf8', 'matches', 'split', 'replace']);
const LIST_METHODS = new Set(['hasAll', 'hasAny', 'hasOnly', 'concat', 'join', 'removeAll', 'toSet']);
const LIST_LITERAL_ARG_METHODS = new Set(['hasAll', 'hasAny', 'hasOnly', 'removeAll']);
const MAP_METHODS = new Set(['keys', 'values', 'get', 'diff']);
const TYPE_GUARD_MAP: Readonly<Record<string, InferredKind>> = {
  string: 'string', int: 'int', float: 'float', number: 'number',
  bool: 'boolean', list: 'array', map: 'object', null: 'null',
};

const MAX_STRINGS = 64;
const MAX_INTS = 128;
const MAX_FLOATS = 64;
const MAX_STR_LEN = 256;
const MAX_SHAPE_LITS = 24;
const MAX_DELTAS = 32;
const MAX_SIZE_TARGET = 12;

function extractScalarLiteral(expr: IRExpr): { ok: true; value: ScalarLiteral } | { ok: false } {
  if (expr.type === 'literal') {
    const v = expr.value;
    if (v === null || typeof v === 'boolean') return { ok: true, value: v };
    if (typeof v === 'string') return v.length <= MAX_STR_LEN ? { ok: true, value: v } : { ok: false };
    if (typeof v === 'number' && Number.isFinite(v)) return { ok: true, value: v };
    return { ok: false };
  }
  if (expr.type === 'unaryOp' && expr.op === '-' && expr.operand.type === 'literal') {
    const v = expr.operand.value;
    if (typeof v === 'number' && Number.isFinite(v)) return { ok: true, value: Object.is(-v, -0) ? 0 : -v };
  }
  return { ok: false };
}

function safeIntLiteral(expr: IRExpr): number | undefined {
  const lit = extractScalarLiteral(expr);
  return lit.ok && typeof lit.value === 'number' && Number.isSafeInteger(lit.value) ? lit.value : undefined;
}

function validTransitionPath(path: string | undefined): string | undefined {
  if (!path) return undefined;
  if (!path.startsWith('before.') && !path.startsWith('after.') && !path.startsWith('input.')) return undefined;
  return path.split('.').some((seg) => FORBIDDEN_PATH_KEYS.has(seg)) ? undefined : path;
}

function sizeReceiverPath(expr: IRExpr): string | undefined {
  return expr.type === 'methodCall' && expr.method === 'size' && expr.args.length === 0
    ? irFieldPath(expr.object)
    : undefined;
}

function parseLinearTerm(
  expr: IRExpr,
  extractBase: (node: IRExpr) => string | undefined,
): { path: string; offset: number } | undefined {
  const direct = validTransitionPath(extractBase(expr));
  if (direct) return { path: direct, offset: 0 };
  if (expr.type !== 'binaryOp' || (expr.op !== '+' && expr.op !== '-')) return undefined;
  const lp = validTransitionPath(extractBase(expr.left));
  const rn = safeIntLiteral(expr.right);
  if (lp && rn !== undefined) return { path: lp, offset: expr.op === '+' ? rn : -rn };
  if (expr.op === '+') {
    const rp = validTransitionPath(extractBase(expr.right));
    const ln = safeIntLiteral(expr.left);
    if (rp && ln !== undefined) return { path: rp, offset: ln };
  }
  return undefined;
}

function orientDelta(
  left: { path: string; offset: number },
  right: { path: string; offset: number },
): PathDeltaHint | undefined {
  if (left.path === right.path) return undefined;
  const la = left.path.startsWith('after.');
  const ra = right.path.startsWith('after.');
  if (la === ra) return undefined;
  const target = la ? left : right;
  const source = la ? right : left;
  const delta = source.offset - target.offset;
  return Number.isSafeInteger(delta) ? { target: target.path, source: source.path, delta } : undefined;
}

function flipOp(op: string): string {
  return op === '<' ? '>' : op === '<=' ? '>=' : op === '>' ? '<' : op === '>=' ? '<=' : op;
}

/** Walk a checked Policy IR to infer shape hints, equality groups, and boundary literal pools. */
export function inferPolicyFuzzHints(checked: CheckedPolicyIR): PolicyFuzzHints {
  const allShapes: InferredShape[] = [];
  const parent: number[] = [];
  const stringSet = new Set<string>();
  const intSet = new Set<number>();
  const floatSet = new Set<number>();
  const sizeDeltas: PathDeltaHint[] = [];
  const valueDeltas: PathDeltaHint[] = [];
  const seenSize = new Set<string>();
  const seenVal = new Set<string>();
  const functionParams = new Map<string, InferredShape[]>();

  const makeShape = (): InferredShape => {
    const id = allShapes.length;
    const shape: InferredShape = {
      id, kinds: new Set(), fields: new Map(), sizeTargets: new Set(),
      sized: false, nonEmpty: false, literals: new Set(),
    };
    allShapes.push(shape);
    parent.push(id);
    return shape;
  };

  const find = (id: number): number => {
    let cur = id;
    while (parent[cur] !== cur) {
      parent[cur] = parent[parent[cur]!]!;
      cur = parent[cur]!;
    }
    return cur;
  };

  const unionShapes = (a: InferredShape, b: InferredShape): void => {
    const ra = find(a.id);
    const rb = find(b.id);
    if (ra !== rb) parent[rb] = ra;
  };

  const ensureField = (shape: InferredShape, key: string): InferredShape | undefined => {
    if (!key || FORBIDDEN_PATH_KEYS.has(key)) return undefined;
    shape.kinds.add('object');
    let child = shape.fields.get(key);
    if (!child) {
      child = makeShape();
      shape.fields.set(key, child);
    }
    return child;
  };

  const ensureItem = (shape: InferredShape, limit?: number): InferredShape => {
    shape.kinds.add('array');
    if (limit !== undefined && Number.isSafeInteger(limit) && limit >= 0) {
      shape.maxItems = shape.maxItems === undefined ? limit : Math.min(shape.maxItems, limit);
    }
    if (!shape.item) shape.item = makeShape();
    return shape.item;
  };

  const harvestScalar = (v: ScalarLiteral): void => {
    if (typeof v === 'string') {
      if (v.length <= MAX_STR_LEN && stringSet.size < MAX_STRINGS) stringSet.add(v);
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      if (Number.isSafeInteger(v)) {
        for (const c of [v - 1, v, v + 1]) {
          if (intSet.size < MAX_INTS && Number.isSafeInteger(c)) intSet.add(c === 0 ? 0 : c);
        }
      } else if (floatSet.size < MAX_FLOATS) {
        floatSet.add(v);
      }
    }
  };

  const addShapeLiteral = (shape: InferredShape, v: ScalarLiteral, neighbors: boolean): void => {
    harvestScalar(v);
    if (shape.literals.size < MAX_SHAPE_LITS) shape.literals.add(v);
    if (typeof v === 'string') shape.kinds.add('string');
    else if (typeof v === 'boolean') shape.kinds.add('boolean');
    else if (v === null) shape.kinds.add('null');
    else if (Number.isSafeInteger(v)) {
      shape.kinds.add('int');
      if (neighbors) {
        for (const c of [v - 1, v + 1]) {
          if (shape.literals.size < MAX_SHAPE_LITS && Number.isSafeInteger(c)) shape.literals.add(c === 0 ? 0 : c);
        }
      }
    } else {
      shape.kinds.add('float');
    }
  };

  const harvestExprLiterals = (expr: IRExpr): void => {
    walkIR(expr, (node) => {
      if (node.type === 'literal' || (node.type === 'unaryOp' && node.op === '-')) {
        const lit = extractScalarLiteral(node);
        if (lit.ok) harvestScalar(lit.value);
      }
    });
  };

  const mergeShapeInto = (src: InferredShape, dst: InferredShape, depth = 0): void => {
    if (src === dst || depth > 8) return;
    for (const k of src.kinds) dst.kinds.add(k);
    if (src.sized) dst.sized = true;
    if (src.nonEmpty) dst.nonEmpty = true;
    if (src.maxItems !== undefined) {
      dst.maxItems = dst.maxItems === undefined ? src.maxItems : Math.min(dst.maxItems, src.maxItems);
    }
    for (const t of src.sizeTargets) dst.sizeTargets.add(t);
    for (const lit of src.literals) if (dst.literals.size < MAX_SHAPE_LITS) dst.literals.add(lit);
    for (const [k, child] of src.fields) {
      const dstChild = ensureField(dst, k);
      if (dstChild) mergeShapeInto(child, dstChild, depth + 1);
    }
    if (src.item) mergeShapeInto(src.item, ensureItem(dst), depth + 1);
  };

  const resolveShape = (expr: IRExpr, scope: ShapeScope): InferredShape | undefined => {
    if (expr.type === 'identifier') return scope.get(expr.name);
    if (expr.type === 'memberAccess') {
      if (FORBIDDEN_PATH_KEYS.has(expr.property)) return undefined;
      const base = resolveShape(expr.object, scope);
      return base ? ensureField(base, expr.property) : undefined;
    }
    if (expr.type === 'bracketAccess') {
      const base = resolveShape(expr.object, scope);
      if (!base) return undefined;
      const idx = extractScalarLiteral(expr.index);
      if (idx.ok && typeof idx.value === 'string') return ensureField(base, idx.value);
      if (idx.ok && typeof idx.value === 'number' && Number.isSafeInteger(idx.value) && idx.value >= 0) {
        if (!base.kinds.has('string')) return ensureItem(base);
      }
    }
    return undefined;
  };

  const recordDelta = (list: PathDeltaHint[], seen: Set<string>, hint: PathDeltaHint | undefined): void => {
    if (!hint || list.length >= MAX_DELTAS) return;
    const key = `${hint.target}|${hint.source}|${hint.delta}`;
    if (!seen.has(key)) { seen.add(key); list.push(hint); }
  };

  const noteSizeCmp = (sizeExpr: IRExpr, op: string, other: IRExpr, scope: ShapeScope): void => {
    if (sizeExpr.type !== 'methodCall' || sizeExpr.method !== 'size' || sizeExpr.args.length !== 0) return;
    const target = resolveShape(sizeExpr.object, scope);
    const n = safeIntLiteral(other);
    if (!target || n === undefined) return;
    if ((op === '>' && n >= 0) || (op === '>=' && n >= 1) || (op === '==' && n >= 1)) target.nonEmpty = true;
    for (const c of [n - 1, n, n + 1]) if (c >= 0 && c <= MAX_SIZE_TARGET) target.sizeTargets.add(c);
  };

  const analyzeLets = (lets: readonly IRLetBinding[], scope: ShapeScope, inTx: boolean): ShapeScope => {
    const next = new Map(scope);
    for (const l of lets) {
      harvestExprLiterals(l.value);
      analyzeExpr(l.value, next, inTx);
      const alias = resolveShape(l.value, next);
      if (alias) next.set(l.name, alias);
      else next.delete(l.name);
    }
    return next;
  };

  const notePlusOperand = (shape: InferredShape | undefined, other: ReturnType<typeof extractScalarLiteral>): void => {
    if (!shape || !other.ok) return;
    if (typeof other.value === 'number') shape.kinds.add(Number.isSafeInteger(other.value) ? 'int' : 'number');
    else if (typeof other.value === 'string') shape.kinds.add('string');
  };

  const analyzeBinary = (expr: Extract<IRExpr, { type: 'binaryOp' }>, scope: ShapeScope, inTx: boolean): void => {
    const ls = resolveShape(expr.left, scope);
    const rs = resolveShape(expr.right, scope);
    const ll = extractScalarLiteral(expr.left);
    const rl = extractScalarLiteral(expr.right);
    if (expr.op === '==' || expr.op === '!=') {
      if (ls && rs) unionShapes(ls, rs);
      if (ls && rl.ok) addShapeLiteral(ls, rl.value, false);
      if (rs && ll.ok) addShapeLiteral(rs, ll.value, false);
      noteSizeCmp(expr.left, expr.op, expr.right, scope);
      noteSizeCmp(expr.right, expr.op, expr.left, scope);
      if (inTx && expr.op === '==') {
        const lSz = parseLinearTerm(expr.left, sizeReceiverPath);
        const rSz = parseLinearTerm(expr.right, sizeReceiverPath);
        if (lSz && rSz) recordDelta(sizeDeltas, seenSize, orientDelta(lSz, rSz));
        const lV = parseLinearTerm(expr.left, irFieldPath);
        const rV = parseLinearTerm(expr.right, irFieldPath);
        if (lV && rV) recordDelta(valueDeltas, seenVal, orientDelta(lV, rV));
      }
    } else if (expr.op === '<' || expr.op === '<=' || expr.op === '>' || expr.op === '>=') {
      noteSizeCmp(expr.left, expr.op, expr.right, scope);
      noteSizeCmp(expr.right, flipOp(expr.op), expr.left, scope);
      if (ls && rl.ok && (typeof rl.value === 'number' || typeof rl.value === 'string')) addShapeLiteral(ls, rl.value, true);
      if (rs && ll.ok && (typeof ll.value === 'number' || typeof ll.value === 'string')) addShapeLiteral(rs, ll.value, true);
    } else if (expr.op === '-' || expr.op === '*' || expr.op === '/' || expr.op === '%') {
      const kind: InferredKind = expr.op === '%' ? 'int' : 'number';
      if (ls) ls.kinds.add(kind);
      if (rs) rs.kinds.add(kind);
    } else if (expr.op === '+') {
      notePlusOperand(ls, rl);
      notePlusOperand(rs, ll);
    } else if (expr.op === '&&' || expr.op === '||') {
      if (ls) ls.kinds.add('boolean');
      if (rs) rs.kinds.add('boolean');
    }
  };

  const analyzeExpr = (expr: IRExpr, scope: ShapeScope, inTx: boolean): void => {
    switch (expr.type) {
      case 'memberAccess':
      case 'bracketAccess':
        resolveShape(expr, scope);
        break;
      case 'isExpr': {
        const target = resolveShape(expr.value, scope);
        const mapped = Object.hasOwn(TYPE_GUARD_MAP, expr.typeName) ? TYPE_GUARD_MAP[expr.typeName] : undefined;
        if (target && mapped) target.kinds.add(mapped);
        break;
      }
      case 'methodCall': {
        if (expr.object.type === 'identifier' && expr.object.name === 'math' && !scope.has('math')) {
          for (const arg of expr.args) resolveShape(arg, scope)?.kinds.add('number');
          break;
        }
        const recv = resolveShape(expr.object, scope);
        if (recv) {
          if (STRING_METHODS.has(expr.method)) recv.kinds.add('string');
          else if (LIST_METHODS.has(expr.method)) {
            const item = ensureItem(recv);
            if (expr.method === 'join') item.kinds.add('string');
            if (LIST_LITERAL_ARG_METHODS.has(expr.method) && expr.args[0]?.type === 'listLiteral') {
              for (const el of expr.args[0].elements) {
                const lit = extractScalarLiteral(el);
                if (lit.ok) addShapeLiteral(item, lit.value, false);
              }
            }
          } else if (MAP_METHODS.has(expr.method)) {
            recv.kinds.add('object');
            const keyLit = expr.method === 'get' && expr.args[0] ? extractScalarLiteral(expr.args[0]) : undefined;
            if (keyLit?.ok && typeof keyLit.value === 'string') ensureField(recv, keyLit.value);
          } else if (expr.method === 'size') {
            recv.sized = true;
          }
        }
        break;
      }
      case 'boundedOp': {
        const listShape = resolveShape(expr.list, scope);
        analyzeExpr(expr.list, scope, inTx);
        if (expr.op === 'append') {
          const suffixShape = resolveShape(expr.suffix, scope);
          const li = listShape ? ensureItem(listShape, expr.limit) : undefined;
          const ri = suffixShape ? ensureItem(suffixShape, expr.limit) : undefined;
          if (li && ri) unionShapes(li, ri);
          analyzeExpr(expr.suffix, scope, inTx);
          return;
        }
        if (expr.op === 'concat') {
          if (listShape) {
            const partShape = ensureItem(listShape, expr.limit);
            ensureItem(partShape, expr.limit);
          }
          if (expr.list.type === 'listLiteral') {
            let sharedItem: ReturnType<typeof ensureItem> | undefined;
            for (const el of expr.list.elements) {
              const partShape = resolveShape(el, scope);
              if (!partShape) continue;
              const elItem = ensureItem(partShape, expr.limit);
              if (sharedItem) unionShapes(sharedItem, elItem);
              else sharedItem = elItem;
            }
          }
          return;
        }
        const itemShape = listShape ? ensureItem(listShape, expr.limit) : undefined;
        const inner = new Map(scope);
        if (expr.op === 'fold') {
          analyzeExpr(expr.initial, scope, inTx);
          inner.delete(expr.accumulator);
        }
        if (itemShape) inner.set(expr.item, itemShape);
        else inner.delete(expr.item);
        const bodyScope = expr.op === 'fold' ? analyzeLets(expr.lets, inner, inTx) : inner;
        analyzeExpr(expr.body, bodyScope, inTx);
        return;
      }
      case 'binaryOp':
        analyzeBinary(expr, scope, inTx);
        break;
      case 'unaryOp': {
        const target = resolveShape(expr.operand, scope);
        if (target && expr.op === '!') target.kinds.add('boolean');
        if (target && expr.op === '-') target.kinds.add('number');
        break;
      }
      case 'inExpr': {
        const elem = resolveShape(expr.element, scope);
        const coll = resolveShape(expr.collection, scope);
        const elemLit = extractScalarLiteral(expr.element);
        if (elem && expr.collection.type === 'listLiteral') {
          for (const el of expr.collection.elements) {
            const lit = extractScalarLiteral(el);
            if (lit.ok) addShapeLiteral(elem, lit.value, false);
          }
        }
        if (coll) {
          if (elemLit.ok && typeof elemLit.value === 'string' && coll.kinds.has('object') && !coll.kinds.has('array')) {
            ensureField(coll, elemLit.value);
          } else if (elemLit.ok && (coll.kinds.has('array') || coll.kinds.size === 0)) {
            addShapeLiteral(ensureItem(coll), elemLit.value, false);
          } else if (elem && !coll.kinds.has('object')) {
            unionShapes(elem, ensureItem(coll));
          }
        }
        break;
      }
      case 'functionCall': {
        const callee = functionParams.get(expr.name);
        if (callee) {
          for (let i = 0; i < expr.args.length && i < callee.length; i++) {
            const argShape = resolveShape(expr.args[i]!, scope);
            if (argShape) mergeShapeInto(callee[i]!, argShape);
          }
        } else if (
          checked.program.kind === 'module' &&
          expr.name === 'when' &&
          expr.args.length === 2 &&
          !checked.functions.has('when')
        ) {
          const condShape = resolveShape(expr.args[0]!, scope);
          if (condShape) condShape.kinds.add('boolean');
        }
        break;
      }
      default:
        break;
    }
    for (const child of irChildren(expr)) analyzeExpr(child, scope, inTx);
  };

  const scanRoot = (expr: IRExpr, scope: ShapeScope, inTx: boolean): void => {
    harvestExprLiterals(expr);
    analyzeExpr(expr, scope, inTx);
  };

  // Analyze functions in topological order so call sites inherit parameter shape hints.
  const fnOrder = checked.topoOrder.length > 0 ? checked.topoOrder : [...checked.functions.keys()];
  for (const name of fnOrder) {
    const entry = checked.functions.get(name);
    if (!entry) continue;
    const { fn, loop } = entry;
    const params = fn.parameters.map(() => makeShape());
    functionParams.set(name, params);
    const scope: ShapeScope = new Map();
    fn.parameters.forEach((p, idx) => scope.set(p, params[idx]!));
    const afterLets = analyzeLets(fn.lets, scope, false);
    if (loop) {
      const listShape = resolveShape(loop.input, afterLets);
      scanRoot(loop.input, afterLets, false);
      const loopScope = new Map(afterLets);
      if (listShape) loopScope.set(loop.item, ensureItem(listShape, loop.limit));
      else loopScope.delete(loop.item);
      if (loop.step.kind === 'update') scanRoot(loop.step.value, loopScope, false);
      else for (const g of loop.step.guards) { scanRoot(g.condition, loopScope, false); scanRoot(g.result, loopScope, false); }
    }
    scanRoot(fn.body, afterLets, false);
  }

  const transitionRoots = { before: makeShape(), after: makeShape(), input: makeShape() };
  transitionRoots.before.kinds.add('object');
  transitionRoots.after.kinds.add('object');
  transitionRoots.input.kinds.add('object');

  const tr = checked.program.transition;
  if (tr) {
    const base: ShapeScope = new Map([
      ['before', transitionRoots.before], ['after', transitionRoots.after], ['input', transitionRoots.input],
    ]);
    if (tr.derivation) scanRoot(tr.derivation.expr, analyzeLets(tr.derivation.lets, base, true), true);
    for (const r of tr.requirements) scanRoot(r.condition, analyzeLets(r.lets, base, true), true);
    for (const set of checked.reads.values()) {
      for (const path of set) {
        const [root, ...rest] = path.split('.');
        if ((root !== 'before' && root !== 'after' && root !== 'input') || !rest.length) continue;
        let cur: InferredShape | undefined = transitionRoots[root];
        for (const seg of rest) cur = cur ? ensureField(cur, seg) : undefined;
      }
    }
    for (const [key, bf] of transitionRoots.before.fields) {
      const af = transitionRoots.after.fields.get(key);
      if (!af) continue;
      if (bf.item && !af.item && (af.kinds.has('array') || af.kinds.size === 0)) {
        mergeShapeInto(bf.item, ensureItem(af, bf.maxItems));
      } else if (af.item && !bf.item && (bf.kinds.has('array') || bf.kinds.size === 0)) {
        mergeShapeInto(af.item, ensureItem(bf, af.maxItems));
      }
    }
  }

  // Propagate inferred kinds, non-emptiness, and literals across equality-linked shapes.
  const groups = new Map<number, InferredShape[]>();
  for (const shape of allShapes) {
    const root = find(shape.id);
    const bucket = groups.get(root);
    if (bucket) bucket.push(shape);
    else groups.set(root, [shape]);
  }
  let nextGroupId = 1;
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const gid = nextGroupId++;
    const kinds = new Set<InferredKind>();
    const lits = new Set<ScalarLiteral>();
    let nonEmpty = false;
    for (const m of members) {
      for (const k of m.kinds) kinds.add(k);
      for (const lit of m.literals) if (lits.size < MAX_SHAPE_LITS) lits.add(lit);
      if (m.nonEmpty) nonEmpty = true;
    }
    for (const m of members) {
      m.eqGroup = gid;
      for (const k of kinds) m.kinds.add(k);
      for (const lit of lits) if (m.literals.size < MAX_SHAPE_LITS) m.literals.add(lit);
      if (nonEmpty) m.nonEmpty = true;
    }
  }

  return {
    transitionRoots, functionParams,
    strings: [...stringSet], ints: [...intSet], floats: [...floatSet],
    sizeDeltas, valueDeltas,
  };
}
