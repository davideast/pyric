import {
  cacheRuleAst,
  getCachedRuleAst,
  matchRtdbExpression,
  type RtdbAstBinaryOperator,
  type RtdbAstNode,
} from '../expression-engine.js';
import type { RtdbRuleExpression } from '../types.js';
import { UNTERMINATED_STRING_LITERAL } from './string-literal.js';
import {
  HAS_CHILDREN_ARGUMENT_COUNT,
  HAS_CHILDREN_ARRAY,
  HAS_CHILDREN_STRINGS,
  MATCHES_REGEX_LITERAL,
  REGEX_FLAGS,
  argumentCountMessage,
  isSupportedRegexFlags,
  operandMessage,
  replaceArgumentMessage,
  stringArgumentMessage,
  type TypedOperator,
} from './type-rules.js';
import { RtdbRegex, compileRtdbRegex } from './regex.js';
import { DataSnapshot, RtdbRuleRuntimeError } from './data-snapshot.js';

export { DataSnapshot, RtdbRuleRuntimeError } from './data-snapshot.js';

export interface SimulatedAuth {
  uid: string;
  token?: Record<string, unknown>;
  /** The sign-in method, read from the token's `firebase.sign_in_provider`
   *  claim on a client session or from an auth override's top level. */
  provider?: unknown;
  [key: string]: unknown;
}

/** Property names that must never be read through rule member/index
 *  access. They expose the JS object graph (`constructor` → `Function`,
 *  `__proto__`/`prototype` → the prototype chain) and are the gadget
 *  keys for a sandbox escape. Real RTDB rule data has no such fields. */
const FORBIDDEN_MEMBERS = new Set(['__proto__', 'prototype', 'constructor']);

/** Read `key` off a rule value without exposing prototype-chain gadgets
 *  or inherited properties. Returns null for forbidden or absent keys. */
function safeMemberRead(recv: unknown, key: string): unknown {
  if (FORBIDDEN_MEMBERS.has(key)) return null;
  if (typeof recv === 'string') {
    // RTDB rules expose `.length` on strings as a property; nothing else.
    return key === 'length' ? recv.length : null;
  }
  if (recv === null || typeof recv !== 'object') return null;
  // Own-property access only — never walk the prototype chain.
  if (!Object.hasOwn(recv as object, key)) return null;
  return (recv as Record<string, unknown>)[key] ?? null;
}

export interface SimulatedQuery {
  orderByChild?: string | null;
  orderByKey?: boolean | null;
  orderByValue?: boolean | null;
  orderByPriority?: boolean | null;
  equalTo?: string | number | boolean | null;
  limitToFirst?: number | null;
  limitToLast?: number | null;
  startAt?: string | number | boolean | null;
  endAt?: string | number | boolean | null;
}

export interface EvalContext {
  auth: SimulatedAuth | null;
  data: DataSnapshot;
  newData: DataSnapshot;
  root: DataSnapshot;
  now: number;
  pathVariableBindings: Record<string, string>;
  query?: SimulatedQuery | null;
}

/** The methods the rules language defines on a data snapshot. */
const SNAPSHOT_METHODS = new Set([
  'val', 'exists', 'hasChild', 'hasChildren', 'isString', 'isNumber',
  'isBoolean', 'child', 'parent', 'getPriority',
]);

/** The methods the rules language defines on a string. */
const STRING_METHODS = new Set([
  'matches', 'contains', 'beginsWith', 'endsWith', 'replace', 'toLowerCase', 'toUpperCase',
]);

/** The one string argument of `method`. Any other value fails the rule: it is never converted to a string. */
function oneStringArgument(method: string, args: readonly unknown[]): string {
  if (args.length !== 1) throw new RtdbRuleRuntimeError(argumentCountMessage(method, 1));
  const [value] = args;
  if (typeof value !== 'string') throw new RtdbRuleRuntimeError(stringArgumentMessage(method));
  return value;
}

/** `hasChildren`'s child names: no argument, or one array of strings. */
function childNamesArgument(args: readonly unknown[]): readonly string[] | undefined {
  if (args.length === 0) return undefined;
  if (args.length > 1) throw new RtdbRuleRuntimeError(HAS_CHILDREN_ARGUMENT_COUNT);
  const [names] = args;
  if (!Array.isArray(names)) throw new RtdbRuleRuntimeError(HAS_CHILDREN_ARRAY);
  if (!names.every((name) => typeof name === 'string')) throw new RtdbRuleRuntimeError(HAS_CHILDREN_STRINGS);
  return names;
}

/** `matches`'s one argument, a regular expression literal. */
function regexArgument(args: readonly unknown[]): RtdbRegex {
  if (args.length !== 1) throw new RtdbRuleRuntimeError(argumentCountMessage('matches', 1));
  const [pattern] = args;
  if (!(pattern instanceof RtdbRegex)) throw new RtdbRuleRuntimeError(MATCHES_REGEX_LITERAL);
  return pattern;
}

/** `replace`'s substring and replacement, both strings. */
function replaceArguments(args: readonly unknown[]): [string, string] {
  if (args.length !== 2) throw new RtdbRuleRuntimeError(argumentCountMessage('replace', 2));
  const [from, to] = args;
  if (typeof from !== 'string') throw new RtdbRuleRuntimeError(replaceArgumentMessage(1));
  if (typeof to !== 'string') throw new RtdbRuleRuntimeError(replaceArgumentMessage(2));
  return [from, to];
}

/** The operators that compare for equality, which read null like any other value. */
const EQUALITY_OPERATORS = new Set<TypedOperator>(['==', '===', '!=', '!==']);
const ARITHMETIC_NUMBER_OPERATORS = new Set<TypedOperator>(['-', '*', '/', '%']);
const ORDERING_OPERATORS = new Set<TypedOperator>(['<', '<=', '>', '>=']);

/** Whether `value` fails an operator that takes it as an operand. */
function isInvalidOperand(operator: TypedOperator, value: unknown): boolean {
  if (value instanceof DataSnapshot || typeof value === 'function') return true;
  if (EQUALITY_OPERATORS.has(operator)) return false;
  if (ARITHMETIC_NUMBER_OPERATORS.has(operator)) return typeof value !== 'number';
  return typeof value !== 'number' && typeof value !== 'string';
}

function applyBinary(operator: RtdbAstBinaryOperator, leftVal: unknown, rightNode: RtdbAstNode, ctx: EvalContext): unknown {
  if (isInvalidOperand(operator, leftVal)) {
    throw new RtdbRuleRuntimeError(operandMessage(operator, 'left'));
  }
  const rightVal = evaluateRtdbAst(rightNode, ctx);
  if (isInvalidOperand(operator, rightVal) || (ORDERING_OPERATORS.has(operator) && typeof leftVal !== typeof rightVal)) {
    throw new RtdbRuleRuntimeError(operandMessage(operator, 'right'));
  }
  switch (operator) {
    // RTDB `==` and `!=` do not convert types: the number 5 does not equal the
    // string '5', and the number 1 does not equal true.
    case '===':
    case '==':
      return leftVal === rightVal;
    case '!==':
    case '!=':
      return leftVal !== rightVal;
    case '>=':
      return (leftVal as number) >= (rightVal as number);
    case '<=':
      return (leftVal as number) <= (rightVal as number);
    case '>':
      return (leftVal as number) > (rightVal as number);
    case '<':
      return (leftVal as number) < (rightVal as number);
    case '+':
      return (leftVal as number) + (rightVal as number);
    case '-':
      return (leftVal as number) - (rightVal as number);
    case '*':
      return (leftVal as number) * (rightVal as number);
    case '/':
      return (rightVal as number) === 0 ? Number.NaN : (leftVal as number) / (rightVal as number);
    case '%':
      return (leftVal as number) % (rightVal as number);
  }
}

/** The rules type name of a value that is neither a snapshot nor a string. */
function runtimeTypeName(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

type BinaryAstNode = Extract<RtdbAstNode, { type: 'binary' }>;

/**
 * Evaluate a pre-parsed RTDB AST node against `ctx`.
 *
 * Logical chains (`||`, `&&`) and left-nested binary chains fold iteratively
 * in loops with exact left-to-right short-circuiting and error propagation
 * (`RtdbRuleRuntimeError` is never swallowed into a raw boolean).
 */
export function evaluateRtdbAst(node: RtdbAstNode, ctx: EvalContext): unknown {
  switch (node.type) {
    case 'paren':
      return evaluateRtdbAst(node.expression, ctx);

    case 'ternary': {
      const c = evaluateRtdbAst(node.test, ctx);
      if (typeof c !== 'boolean') throw new RtdbRuleRuntimeError('condition of ? must be boolean.');
      return c ? evaluateRtdbAst(node.consequent, ctx) : evaluateRtdbAst(node.alternate, ctx);
    }

    case 'logical': {
      const { operator, terms } = node;
      const first = evaluateRtdbAst(terms[0]!, ctx);
      if (typeof first !== 'boolean') {
        throw new RtdbRuleRuntimeError(`Left operand of ${operator} must be boolean.`);
      }
      if (operator === '||') {
        if (first) return true;
        for (let i = 1; i < terms.length; i++) {
          const next = evaluateRtdbAst(terms[i]!, ctx);
          if (typeof next !== 'boolean') {
            throw new RtdbRuleRuntimeError('Right operand of || must be boolean.');
          }
          if (next) return true;
        }
        return false;
      }
      if (!first) return false;
      for (let i = 1; i < terms.length; i++) {
        const next = evaluateRtdbAst(terms[i]!, ctx);
        if (typeof next !== 'boolean') {
          throw new RtdbRuleRuntimeError('Right operand of && must be boolean.');
        }
        if (!next) return false;
      }
      return true;
    }

    case 'binary': {
      if (node.left.type !== 'binary') {
        return applyBinary(node.operator, evaluateRtdbAst(node.left, ctx), node.right, ctx);
      }
      const spine: BinaryAstNode[] = [];
      let cursor: RtdbAstNode = node;
      while (cursor.type === 'binary') {
        spine.push(cursor);
        cursor = cursor.left;
      }
      let value = evaluateRtdbAst(cursor, ctx);
      for (let i = spine.length - 1; i >= 0; i--) {
        const step = spine[i]!;
        value = applyBinary(step.operator, value, step.right, ctx);
      }
      return value;
    }

    case 'unary': {
      const val = evaluateRtdbAst(node.argument, ctx);
      if (node.operator === '!') {
        if (typeof val !== 'boolean') {
          throw new RtdbRuleRuntimeError('! only operates on booleans.');
        }
        return !val;
      }
      if (typeof val !== 'number') {
        throw new RtdbRuleRuntimeError('Invalid unary - expression: operand is not a number.');
      }
      return -val;
    }

    case 'call': {
      const recv = evaluateRtdbAst(node.receiver, ctx);
      const method = node.method;
      const argValues = node.args.length === 0 ? [] : node.args.map((a) => evaluateRtdbAst(a, ctx));

      if (recv instanceof DataSnapshot) {
        switch (method) {
          case 'val': return recv.val();
          case 'exists': return recv.exists();
          case 'hasChild': return recv.hasChild(oneStringArgument(method, argValues));
          case 'hasChildren': return recv.hasChildren(childNamesArgument(argValues));
          case 'isString': return recv.isString();
          case 'isNumber': return recv.isNumber();
          case 'isBoolean': return recv.isBoolean();
          case 'child': return recv.child(oneStringArgument(method, argValues));
          case 'parent': return recv.parent();
          case 'getPriority': return recv.getPriority();
          default: throw new Error(`Unknown DataSnapshot method: ${method}`);
        }
      }

      if (typeof recv === 'string') {
        switch (method) {
          case 'matches': return regexArgument(argValues).test(recv);
          case 'contains': return recv.includes(oneStringArgument(method, argValues));
          case 'beginsWith': return recv.startsWith(oneStringArgument(method, argValues));
          case 'endsWith': return recv.endsWith(oneStringArgument(method, argValues));
          case 'replace': {
            // Production's String.replace substitutes EVERY occurrence of the substring (r11).
            const [from, to] = replaceArguments(argValues);
            return from === '' ? recv : recv.split(from).join(to);
          }
          case 'toLowerCase': return recv.toLowerCase();
          case 'toUpperCase': return recv.toUpperCase();
          default:
            if (SNAPSHOT_METHODS.has(method)) {
              throw new RtdbRuleRuntimeError(`Method '${method}' is not defined on a string.`);
            }
            throw new Error(`Unknown string method: ${method}`);
        }
      }

      // A rules method called on a value of another runtime type, such as a
      // number from `newData.val()` or null from a missing child. `undefined`
      // comes only from an identifier the evaluator does not bind, which is
      // not a runtime value.
      const isRulesMethod = SNAPSHOT_METHODS.has(method) || STRING_METHODS.has(method);
      if (isRulesMethod && recv !== undefined) {
        throw new RtdbRuleRuntimeError(`Method '${method}' is not defined on ${runtimeTypeName(recv)}.`);
      }

      // No generic method-call fallback: only allowlisted DataSnapshot and string methods may be called.
      throw new Error(`Unknown method '${method}' for the given value.`);
    }

    case 'member': {
      const recv = evaluateRtdbAst(node.object, ctx);
      const prop = node.property;
      if (prop === 'length') {
        if (typeof recv === 'string') return recv.length;
        throw new RtdbRuleRuntimeError("No such method/property 'length'.");
      }
      if (recv === null || recv === undefined) return null;
      return safeMemberRead(recv, prop);
    }

    case 'index': {
      const recv = evaluateRtdbAst(node.object, ctx);
      const idx = evaluateRtdbAst(node.index, ctx);
      if (typeof idx !== 'string' && typeof idx !== 'number') {
        throw new RtdbRuleRuntimeError('Invalid property access.');
      }
      if (recv === null || recv === undefined) return null;
      return safeMemberRead(recv, String(idx));
    }

    case 'array':
      return node.elements.map((e) => evaluateRtdbAst(e, ctx));

    case 'number':
      return node.value;

    case 'string':
      if (node.hasRawNewline) {
        throw new SyntaxError(UNTERMINATED_STRING_LITERAL);
      }
      return node.value;

    case 'regex':
      if (!isSupportedRegexFlags(node.flags)) throw new RtdbRuleRuntimeError(REGEX_FLAGS);
      return compileRtdbRegex(node.body, node.flags);

    case 'boolean':
      return node.value;

    case 'null':
      return null;

    case 'identifier': {
      const { name, isPathVariable } = node;
      // Only a `$` name reads a path variable, so a `$data` wildcard never
      // shadows the built-in `data` snapshot.
      if (isPathVariable) {
        const bindings = ctx?.pathVariableBindings;
        if (bindings !== undefined) {
          if (Object.hasOwn(bindings, name)) return bindings[name];
          const bareName = name.slice(1);
          if (Object.hasOwn(bindings, bareName)) return bindings[bareName];
        }
        return undefined;
      }
      switch (name) {
        case 'auth': return ctx?.auth ?? null;
        case 'data': return ctx?.data;
        case 'newData': return ctx?.newData;
        case 'root': return ctx?.root;
        case 'now': return ctx?.now;
        case 'query': return ctx?.query ?? null;
        default: return undefined;
      }
    }
  }
}

/** Evaluates expression text, parsing it on every call. */
export function evaluateRtdbExpression(raw: string, ctx: EvalContext): unknown {
  const matched = matchRtdbExpression(raw);
  if (!matched.ok) throw new Error(matched.message);
  return evaluateRtdbAst(matched.ast.root, ctx);
}

/** Evaluates a compiled rule, reusing the AST cached during compilation (zero re-parses). */
export function evaluateRtdbRule(rule: RtdbRuleExpression, ctx: EvalContext): unknown {
  let ast = getCachedRuleAst(rule);
  if (ast === undefined) {
    const matched = matchRtdbExpression(rule.raw);
    if (!matched.ok) throw new Error(matched.message);
    ast = matched.ast;
    cacheRuleAst(rule, ast);
  }
  return evaluateRtdbAst(ast.root, ctx);
}
