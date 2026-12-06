/**
 * What one RTDB rule expression reads and when it is constant, as the
 * security lint in `ruleset-lint.ts` needs it.
 *
 * Constant folding follows the rules language's error semantics: an error
 * while evaluating a rule fails that rule, and `||` does not absorb an error
 * on its left (corpus r26-rule-runtime-error), so `true || X` folds to true
 * but `X || true` does not. Each rule is folded once for a signed-out
 * request and once for a signed-in one: `auth`, `auth.uid` and
 * `auth.token.<claim>` are null for a signed-out client without error
 * (corpus r49), so a rule over `auth` alone has a value in each case.
 */
import {
  cacheRuleAst,
  getCachedRuleAst,
  matchRtdbExpression,
  type RtdbAstNode,
} from '../expression-engine.js';
import type { RtdbRuleExpression } from '../types.js';

/** What one parsed rule expression reads, as the checks need it. */
export interface ExpressionFacts {
  /** The whole expression's value when it is the same for every request. */
  constant: boolean | undefined;
  /** Its value for every signed-out request, when that is fixed. */
  signedOut: boolean | undefined;
  /** Its value for every signed-in request, when that is fixed. */
  signedIn: boolean | undefined;
  readsAuth: boolean;
  readsData: boolean;
  readsRoot: boolean;
  /** Occurrences of `newData` as a root identifier. */
  newDataReads: number;
  /** Reads of `newData` that leave the node through `parent()`, reading another node's new value. */
  newDataEscapes: number;
  /** Occurrences of `newData.exists()` or `newData.val() != null`. */
  newDataExistsCalls: number;
  /** `newData.child(...)`, `newData.hasChild(...)`, or `newData.hasChildren([...])`: a check on named children. */
  checksNamedChildren: boolean;
  /** Whether this rule can evaluate to `true` when the descendant at `relSegments` is deleted (`null`). */
  canGrantOnDelete: (relSegments: string[]) => boolean;
}

interface FactsAccumulator {
  readsAuth: boolean;
  readsData: boolean;
  readsRoot: boolean;
  newDataReads: number;
  newDataEscapes: number;
  newDataExistsCalls: number;
  checksNamedChildren: boolean;
}

/**
 * A value known to be non-null and nothing more: a path variable, or `auth`
 * and `auth.uid` for a signed-in client.
 */
const NON_NULL: unique symbol = Symbol('non-null');

type ConstVal = boolean | number | string | null | typeof NON_NULL | undefined;

/**
 * Which requests a fold assumes: any request, a signed-out one (`auth` is
 * null), or a signed-in one (`auth` and `auth.uid` are non-null).
 */
type AuthCase = 'any' | 'signed-out' | 'signed-in';

/**
 * A receiver whose member reads null for a signed-out client: `auth` or
 * `auth.token`, so `auth.uid` and `auth.token.admin`, the reads r49
 * captures. Any other read through a null, such as `auth.uid.length`, is not
 * captured (the simulator raises an error there) and is not folded.
 */
const AUTH_MEMBER_RECEIVER = /^auth(\s*\.\s*token)?$/;

function identValue(name: string, world: AuthCase): ConstVal {
  if (world === 'any') return undefined;
  if (name.startsWith('$')) return NON_NULL;
  if (name !== 'auth') return undefined;
  return world === 'signed-out' ? null : NON_NULL;
}

function authMemberValue(receiver: RtdbAstNode, member: string, world: AuthCase, source: string): ConstVal {
  const recvSource = source.slice(receiver.start, receiver.end);
  if (!AUTH_MEMBER_RECEIVER.test(recvSource)) return undefined;
  if (world === 'signed-out') return null;
  return world === 'signed-in' && member === 'uid' && recvSource === 'auth' ? NON_NULL : undefined;
}

type DeleteVal = ConstVal | 'exists-false' | 'delete-guard';

const NULL_FALSE_METHODS = new Set(['exists', 'isString', 'isNumber', 'isBoolean', 'hasChild', 'hasChildren']);

function isDeniedOrGuarded(v: DeleteVal): boolean {
  return v === false || v === 'exists-false' || v === 'delete-guard';
}

function isNullWhenDeleted(snapPath: string[], relSegments: string[]): boolean {
  return snapPath.length >= relSegments.length && relSegments.every((seg, i) => snapPath[i] === seg);
}

function newDataRelPath(node: RtdbAstNode, source: string): string[] | undefined {
  let current = node;
  while (current.type === 'paren') current = current.expression;
  if (current.type === 'identifier') {
    return current.name === 'newData' ? [] : undefined;
  }
  if (current.type === 'call') {
    const base = newDataRelPath(current.receiver, source);
    if (base === undefined || base[0] === '.val()') return undefined;
    if (current.method === 'val' && base.length === 0 && current.args.length === 0) return ['.val()'];
    if (current.method === 'child') {
      const argVal = current.args.length === 1 ? constIn(current.args[0]!, 'any', source) : undefined;
      return typeof argVal === 'string' ? [...base, ...argVal.split('/').filter(Boolean)] : undefined;
    }
    return current.method === 'parent' && base.length > 0 ? base.slice(0, -1) : undefined;
  }
  return undefined;
}

function isRootNewData(node: RtdbAstNode, source: string): boolean {
  const rel = newDataRelPath(node, source);
  return rel !== undefined && rel.length === 0;
}

function foldChain<V>(
  terms: readonly RtdbAstNode[],
  valueOf: (term: RtdbAstNode) => V,
  step: (left: V, right: () => V) => V,
): V {
  let value = valueOf(terms[0]!);
  for (let i = 1; i < terms.length; i++) {
    const term = terms[i]!;
    value = step(value, () => valueOf(term));
  }
  return value;
}

function constAnd(l: ConstVal, right: () => ConstVal): ConstVal {
  if (l === false) return false;
  // An error on the left of `&&` fails the rule (corpus r41), so `X && false`
  // is not constant false unless X is constant boolean.
  if (l !== true) return undefined;
  const r = right();
  return typeof r === 'boolean' ? r : undefined;
}

function constOr(l: ConstVal, right: () => ConstVal): ConstVal {
  if (l === true) return true;
  // An error on the left of `||` fails the rule, so `X || true` is not
  // constant unless X is.
  if (l !== false) return undefined;
  const r = right();
  return typeof r === 'boolean' ? r : undefined;
}

function deleteAnd(l: DeleteVal, right: () => DeleteVal): DeleteVal {
  const r = right();
  if (l === false || l === 'exists-false' || r === false || r === 'exists-false') return false;
  if (l === 'delete-guard' || r === 'delete-guard') return 'delete-guard';
  return l === true && r === true ? true : undefined;
}

function deleteOr(l: DeleteVal, right: () => DeleteVal): DeleteVal {
  if (l === true) return true;
  const r = right();
  if (isDeniedOrGuarded(l) && isDeniedOrGuarded(r)) {
    return l === 'delete-guard' || r === 'delete-guard' ? 'delete-guard' : false;
  }
  return isDeniedOrGuarded(l) && r === true ? true : undefined;
}

type BinaryAstNode = Extract<RtdbAstNode, { type: 'binary' }>;

function applyConstBinary(op: BinaryAstNode['operator'], l: ConstVal, r: ConstVal): ConstVal {
  switch (op) {
    case '*':
      return typeof l === 'number' && typeof r === 'number' && Number.isFinite(l * r) ? l * r : undefined;
    case '/':
      return typeof l === 'number' && typeof r === 'number' && r !== 0 && Number.isFinite(l / r) ? l / r : undefined;
    case '%':
      return typeof l === 'number' && typeof r === 'number' && r !== 0 && Number.isFinite(l % r) ? l % r : undefined;
    case '-':
      return typeof l === 'number' && typeof r === 'number' && Number.isFinite(l - r) ? l - r : undefined;
    case '+':
      if (typeof l === 'number' && typeof r === 'number') return Number.isFinite(l + r) ? l + r : undefined;
      return typeof l === 'string' && typeof r === 'string' ? l + r : undefined;
    case '>':
    case '>=':
    case '<':
    case '<=':
      if (!((typeof l === 'number' && typeof r === 'number') || (typeof l === 'string' && typeof r === 'string'))) {
        return undefined;
      }
      if (op === '>') return l > r;
      if (op === '>=') return l >= r;
      if (op === '<') return l < r;
      return l <= r;
    case '===':
    case '==':
    case '!==':
    case '!=': {
      const equal = op === '===' || op === '==';
      if (l === undefined || r === undefined) return undefined;
      if (l === NON_NULL || r === NON_NULL) {
        if (l !== null && r !== null) return undefined;
        return !equal;
      }
      return equal ? l === r : l !== r;
    }
  }
}

function constIn(node: RtdbAstNode, world: AuthCase, source: string): ConstVal {
  switch (node.type) {
    case 'paren':
      return constIn(node.expression, world, source);
    case 'identifier':
      return identValue(node.name, world);
    case 'member':
      return authMemberValue(node.object, node.property, world, source);
    case 'boolean':
      return node.value;
    case 'null':
      return null;
    case 'number':
      return Number.isFinite(node.value) ? node.value : undefined;
    case 'string':
      return node.hasRawNewline ? undefined : node.value;
    case 'unary': {
      const value = constIn(node.argument, world, source);
      if (node.operator === '!') return typeof value === 'boolean' ? !value : undefined;
      return typeof value === 'number' && Number.isFinite(-value) ? -value : undefined;
    }
    case 'binary': {
      const spine: BinaryAstNode[] = [];
      let cursor: RtdbAstNode = node;
      while (cursor.type === 'binary') {
        spine.push(cursor);
        cursor = cursor.left;
      }
      let left = constIn(cursor, world, source);
      for (let i = spine.length - 1; i >= 0; i--) {
        const step = spine[i]!;
        const right = constIn(step.right, world, source);
        left = applyConstBinary(step.operator, left, right);
      }
      return left;
    }
    case 'logical':
      return foldChain(
        node.terms,
        (term) => constIn(term, world, source),
        node.operator === '&&' ? constAnd : constOr,
      );
    case 'ternary': {
      const c = constIn(node.test, world, source);
      if (c === true) return constIn(node.consequent, world, source);
      if (c === false) return constIn(node.alternate, world, source);
      return undefined;
    }
    default:
      return undefined;
  }
}

function constantBool(node: RtdbAstNode, world: AuthCase, source: string): boolean | undefined {
  const v = constIn(node, world, source);
  return typeof v === 'boolean' ? v : undefined;
}

function collect(root: RtdbAstNode, acc: FactsAccumulator, source: string): void {
  const stack: RtdbAstNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    switch (node.type) {
      case 'paren':
        stack.push(node.expression);
        break;
      case 'call':
        if (isRootNewData(node.receiver, source)) {
          const method = node.method;
          if (method === 'exists') acc.newDataExistsCalls++;
          if (method === 'parent') acc.newDataEscapes++;
          if (method === 'hasChild' || method === 'child') acc.checksNamedChildren = true;
          if (method === 'hasChildren' && node.args.length > 0) acc.checksNamedChildren = true;
        }
        for (let i = node.args.length - 1; i >= 0; i--) stack.push(node.args[i]!);
        stack.push(node.receiver);
        break;
      case 'binary':
        if (node.operator === '!==' || node.operator === '!=') {
          if (
            (newDataRelPath(node.left, source)?.join('/') === '.val()' && constIn(node.right, 'any', source) === null) ||
            (newDataRelPath(node.right, source)?.join('/') === '.val()' && constIn(node.left, 'any', source) === null)
          ) {
            acc.newDataExistsCalls++;
          }
        }
        stack.push(node.right, node.left);
        break;
      case 'logical':
        for (let i = node.terms.length - 1; i >= 0; i--) stack.push(node.terms[i]!);
        break;
      case 'ternary':
        stack.push(node.alternate, node.consequent, node.test);
        break;
      case 'unary':
        stack.push(node.argument);
        break;
      case 'member':
        stack.push(node.object);
        break;
      case 'index':
        stack.push(node.index, node.object);
        break;
      case 'array':
        for (let i = node.elements.length - 1; i >= 0; i--) stack.push(node.elements[i]!);
        break;
      case 'identifier':
        if (node.name === 'auth') acc.readsAuth = true;
        else if (node.name === 'data') acc.readsData = true;
        else if (node.name === 'root') acc.readsRoot = true;
        else if (node.name === 'newData') acc.newDataReads++;
        break;
      case 'string':
      case 'number':
      case 'regex':
      case 'boolean':
      case 'null':
        break;
    }
  }
}

function evalOnDelete(node: RtdbAstNode, relSegments: string[], source: string): DeleteVal {
  switch (node.type) {
    case 'paren':
      return evalOnDelete(node.expression, relSegments, source);
    case 'call': {
      const snapPath = newDataRelPath(node.receiver, source);
      const method = node.method;
      if (snapPath !== undefined && snapPath[0] !== '.val()') {
        if (isNullWhenDeleted(snapPath, relSegments)) {
          if (method === 'exists') return 'exists-false';
          if (NULL_FALSE_METHODS.has(method)) return false;
          if (method === 'val' || method === 'getPriority') return null;
        }
        let childArgs: readonly RtdbAstNode[] = [];
        if (method === 'hasChild' && node.args.length === 1) {
          childArgs = [node.args[0]!];
        } else if (method === 'hasChildren' && node.args.length === 1 && node.args[0]!.type === 'array') {
          childArgs = node.args[0]!.elements;
        }
        for (const el of childArgs) {
          const elVal = constIn(el, 'any', source);
          if (typeof elVal === 'string' && isNullWhenDeleted([...snapPath, ...elVal.split('/').filter(Boolean)], relSegments)) {
            return false;
          }
        }
      }
      return evalOnDelete(node.receiver, relSegments, source) === null ? false : undefined;
    }
    case 'member':
      return evalOnDelete(node.object, relSegments, source) === null ? false : undefined;
    case 'unary': {
      if (node.operator === '!') {
        const v = evalOnDelete(node.argument, relSegments, source);
        if (v === 'exists-false') return 'delete-guard';
        if (v === 'delete-guard') return false;
        return typeof v === 'boolean' ? !v : undefined;
      }
      return constIn(node, 'any', source);
    }
    case 'binary': {
      const op = node.operator;
      if (op === '>' || op === '>=' || op === '<' || op === '<=') {
        if (evalOnDelete(node.left, relSegments, source) === null || evalOnDelete(node.right, relSegments, source) === null) {
          return false;
        }
        return constIn(node, 'any', source);
      }
      if (op === '===' || op === '==') {
        const l = evalOnDelete(node.left, relSegments, source);
        const r = evalOnDelete(node.right, relSegments, source);
        if (l === null && r === null && (constIn(node.left, 'any', source) === null) !== (constIn(node.right, 'any', source) === null)) {
          return 'delete-guard';
        }
        if (l !== undefined && r !== undefined) return l === r;
        if ((l === null && constIn(node.left, 'any', source) !== null) || (r === null && constIn(node.right, 'any', source) !== null)) {
          return false;
        }
        return undefined;
      }
      if (op === '!==' || op === '!=') {
        const l = evalOnDelete(node.left, relSegments, source);
        const r = evalOnDelete(node.right, relSegments, source);
        return l !== undefined && r !== undefined ? l !== r : undefined;
      }
      return constIn(node, 'any', source);
    }
    case 'logical':
      return foldChain(
        node.terms,
        (term) => evalOnDelete(term, relSegments, source),
        node.operator === '&&' ? deleteAnd : deleteOr,
      );
    case 'ternary': {
      const c = evalOnDelete(node.test, relSegments, source);
      if (c === true) return evalOnDelete(node.consequent, relSegments, source);
      if (c === false || c === 'exists-false') return evalOnDelete(node.alternate, relSegments, source);
      if (
        isDeniedOrGuarded(evalOnDelete(node.consequent, relSegments, source)) &&
        isDeniedOrGuarded(evalOnDelete(node.alternate, relSegments, source))
      ) {
        return false;
      }
      return undefined;
    }
    default:
      return constIn(node, 'any', source);
  }
}

/**
 * The facts of a rule expression, or undefined when it does not parse or
 * production refuses it at deploy: a refused rule never runs, so it grants
 * nothing to lint.
 */
export function factsOf(rule: RtdbRuleExpression | undefined): ExpressionFacts | undefined {
  if (rule === undefined || !rule.parsed.valid || rule.parsed.errors.length > 0) return undefined;
  let ast = getCachedRuleAst(rule);
  if (ast === undefined) {
    const matched = matchRtdbExpression(rule.raw);
    if (!matched.ok) return undefined;
    ast = matched.ast;
    cacheRuleAst(rule, ast);
  }
  const { root, source } = ast;
  const acc: FactsAccumulator = {
    readsAuth: false,
    readsData: false,
    readsRoot: false,
    newDataReads: 0,
    newDataEscapes: 0,
    newDataExistsCalls: 0,
    checksNamedChildren: false,
  };
  collect(root, acc, source);
  const signedOut = constantBool(root, 'signed-out', source);
  const signedIn = constantBool(root, 'signed-in', source);
  const constant = signedOut !== undefined && signedOut === signedIn ? signedOut : undefined;
  return {
    constant,
    signedOut,
    signedIn,
    ...acc,
    canGrantOnDelete: (relSegments: string[]) =>
      constant !== false && !isDeniedOrGuarded(evalOnDelete(root, relSegments, source)),
  };
}
