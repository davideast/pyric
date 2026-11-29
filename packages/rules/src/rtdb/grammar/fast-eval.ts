import type { FastExpr } from './fast-parser.js';
import { DataSnapshot, RtdbRuleRuntimeError } from './data-snapshot.js';
import { RtdbRegex, compileRtdbRegex } from './regex.js';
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
import type { EvalContext } from './simulator.js';

const FORBIDDEN_MEMBERS = new Set(['__proto__', 'prototype', 'constructor']);
const SNAPSHOT_METHODS = new Set([
  'val', 'exists', 'hasChild', 'hasChildren', 'isString', 'isNumber',
  'isBoolean', 'child', 'parent', 'getPriority',
]);
const STRING_METHODS = new Set([
  'matches', 'contains', 'beginsWith', 'endsWith', 'replace', 'toLowerCase', 'toUpperCase',
]);

function safeMemberRead(recv: unknown, key: string): unknown {
  if (FORBIDDEN_MEMBERS.has(key)) return null;
  if (typeof recv === 'string') return key === 'length' ? recv.length : null;
  if (recv === null || typeof recv !== 'object') return null;
  if (!Object.hasOwn(recv as object, key)) return null;
  return (recv as Record<string, unknown>)[key] ?? null;
}

function runtimeTypeName(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function oneStringArg(method: string, args: readonly unknown[]): string {
  if (args.length !== 1) throw new RtdbRuleRuntimeError(argumentCountMessage(method, 1));
  const value = args[0];
  if (typeof value !== 'string') throw new RtdbRuleRuntimeError(stringArgumentMessage(method));
  return value;
}

function childNamesArg(args: readonly unknown[]): readonly string[] | undefined {
  if (args.length === 0) return undefined;
  if (args.length > 1) throw new RtdbRuleRuntimeError(HAS_CHILDREN_ARGUMENT_COUNT);
  const names = args[0];
  if (!Array.isArray(names)) throw new RtdbRuleRuntimeError(HAS_CHILDREN_ARRAY);
  for (let i = 0; i < names.length; i++) {
    if (typeof names[i] !== 'string') throw new RtdbRuleRuntimeError(HAS_CHILDREN_STRINGS);
  }
  return names;
}

function regexArg(args: readonly unknown[]): RtdbRegex {
  if (args.length !== 1) throw new RtdbRuleRuntimeError(argumentCountMessage('matches', 1));
  const pattern = args[0];
  if (!(pattern instanceof RtdbRegex)) throw new RtdbRuleRuntimeError(MATCHES_REGEX_LITERAL);
  return pattern;
}

function replaceArgs(args: readonly unknown[]): [string, string] {
  if (args.length !== 2) throw new RtdbRuleRuntimeError(argumentCountMessage('replace', 2));
  const [from, to] = args;
  if (typeof from !== 'string') throw new RtdbRuleRuntimeError(replaceArgumentMessage(1));
  if (typeof to !== 'string') throw new RtdbRuleRuntimeError(replaceArgumentMessage(2));
  return [from, to];
}

function evalBinary(op: TypedOperator, leftNode: FastExpr, rightNode: FastExpr, ctx: EvalContext): unknown {
  const l = evalFastRtdbExpr(leftNode, ctx);
  if (l instanceof DataSnapshot || typeof l === 'function') {
    throw new RtdbRuleRuntimeError(operandMessage(op, 'left'));
  }
  if (op === '==' || op === '===' || op === '!=' || op === '!==') {
    const r = evalFastRtdbExpr(rightNode, ctx);
    if (r instanceof DataSnapshot || typeof r === 'function') {
      throw new RtdbRuleRuntimeError(operandMessage(op, 'right'));
    }
    return op === '==' || op === '===' ? l === r : l !== r;
  }
  if (op === '-' || op === '*' || op === '/' || op === '%') {
    if (typeof l !== 'number') throw new RtdbRuleRuntimeError(operandMessage(op, 'left'));
    const r = evalFastRtdbExpr(rightNode, ctx);
    if (typeof r !== 'number') throw new RtdbRuleRuntimeError(operandMessage(op, 'right'));
    if (op === '-') return l - r;
    if (op === '*') return l * r;
    if (op === '/') return r === 0 ? Number.NaN : l / r;
    return l % r;
  }
  if (typeof l !== 'number' && typeof l !== 'string') {
    throw new RtdbRuleRuntimeError(operandMessage(op, 'left'));
  }
  const r = evalFastRtdbExpr(rightNode, ctx);
  if (typeof r !== 'number' && typeof r !== 'string') {
    throw new RtdbRuleRuntimeError(operandMessage(op, 'right'));
  }
  if (op === '+') return (l as number) + (r as number);
  if (typeof l !== typeof r) throw new RtdbRuleRuntimeError(operandMessage(op, 'right'));
  if (op === '>=') return l >= r;
  if (op === '<=') return l <= r;
  if (op === '>') return l > r;
  return l < r;
}

function evalCall(receiverNode: FastExpr, method: string, argNodes: readonly FastExpr[], ctx: EvalContext): unknown {
  const recv = evalFastRtdbExpr(receiverNode, ctx);
  const argc = argNodes.length;
  // Hot zero-arg and single-arg DataSnapshot dispatch without array allocation.
  if (recv instanceof DataSnapshot) {
    if (argc === 0) {
      switch (method) {
        case 'val': return recv.val();
        case 'exists': return recv.exists();
        case 'isString': return recv.isString();
        case 'isNumber': return recv.isNumber();
        case 'isBoolean': return recv.isBoolean();
        case 'parent': return recv.parent();
        case 'getPriority': return recv.getPriority();
        case 'hasChildren': return recv.hasChildren(undefined);
        case 'child':
        case 'hasChild':
          throw new RtdbRuleRuntimeError(argumentCountMessage(method, 1));
        default:
          throw new Error(`Unknown DataSnapshot method: ${method}`);
      }
    }
    if (argc === 1 && (method === 'child' || method === 'hasChild')) {
      const a0 = evalFastRtdbExpr(argNodes[0]!, ctx);
      if (typeof a0 !== 'string') throw new RtdbRuleRuntimeError(stringArgumentMessage(method));
      return method === 'child' ? recv.child(a0) : recv.hasChild(a0);
    }
    const argValues = new Array<unknown>(argc);
    for (let i = 0; i < argc; i++) argValues[i] = evalFastRtdbExpr(argNodes[i]!, ctx);
    switch (method) {
      case 'val': return recv.val();
      case 'exists': return recv.exists();
      case 'hasChild': return recv.hasChild(oneStringArg(method, argValues));
      case 'hasChildren': return recv.hasChildren(childNamesArg(argValues));
      case 'isString': return recv.isString();
      case 'isNumber': return recv.isNumber();
      case 'isBoolean': return recv.isBoolean();
      case 'child': return recv.child(oneStringArg(method, argValues));
      case 'parent': return recv.parent();
      case 'getPriority': return recv.getPriority();
      default: throw new Error(`Unknown DataSnapshot method: ${method}`);
    }
  }

  const argValues = new Array<unknown>(argc);
  for (let i = 0; i < argc; i++) argValues[i] = evalFastRtdbExpr(argNodes[i]!, ctx);

  if (typeof recv === 'string') {
    switch (method) {
      case 'matches': return regexArg(argValues).test(recv);
      case 'contains': return recv.includes(oneStringArg(method, argValues));
      case 'beginsWith': return recv.startsWith(oneStringArg(method, argValues));
      case 'endsWith': return recv.endsWith(oneStringArg(method, argValues));
      case 'replace': {
        const [from, to] = replaceArgs(argValues);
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

  if ((SNAPSHOT_METHODS.has(method) || STRING_METHODS.has(method)) && recv !== undefined) {
    throw new RtdbRuleRuntimeError(`Method '${method}' is not defined on ${runtimeTypeName(recv)}.`);
  }
  throw new Error(`Unknown method '${method}' for the given value.`);
}

/** Evaluate a parsed `FastExpr` under `ctx` with exact RTDB simulator semantics. */
export function evalFastRtdbExpr(node: FastExpr, ctx: EvalContext): unknown {
  switch (node.kind) {
    case 'boolean': return node.value;
    case 'number': return node.value;
    case 'string': return node.value;
    case 'null': return null;
    case 'paren': return evalFastRtdbExpr(node.inner, ctx);
    case 'ident': {
      const name = node.name;
      if (node.isDollar) {
        const bindings = ctx?.pathVariableBindings;
        if (bindings !== undefined) {
          if (name in bindings) return bindings[name];
          const bare = name.slice(1);
          if (bare in bindings) return bindings[bare];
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
    case 'logical': {
      const terms = node.terms;
      const first = evalFastRtdbExpr(terms[0]!, ctx);
      if (node.op === '||') {
        if (typeof first !== 'boolean') throw new RtdbRuleRuntimeError('Left operand of || must be boolean.');
        if (first) return true;
        for (let i = 1; i < terms.length; i++) {
          const r = evalFastRtdbExpr(terms[i]!, ctx);
          if (typeof r !== 'boolean') throw new RtdbRuleRuntimeError('Right operand of || must be boolean.');
          if (r) return true;
        }
        return false;
      }
      if (typeof first !== 'boolean') throw new RtdbRuleRuntimeError('Left operand of && must be boolean.');
      if (!first) return false;
      for (let i = 1; i < terms.length; i++) {
        const r = evalFastRtdbExpr(terms[i]!, ctx);
        if (typeof r !== 'boolean') throw new RtdbRuleRuntimeError('Right operand of && must be boolean.');
        if (!r) return false;
      }
      return true;
    }
    case 'binary':
      return evalBinary(node.op, node.left, node.right, ctx);
    case 'unary': {
      const val = evalFastRtdbExpr(node.arg, ctx);
      if (node.op === '!') return typeof val === 'boolean' ? !val : false;
      if (typeof val !== 'number') {
        throw new RtdbRuleRuntimeError('Invalid unary - expression: operand is not a number.');
      }
      return -val;
    }
    case 'call':
      return evalCall(node.receiver, node.method, node.args, ctx);
    case 'member': {
      const recv = evalFastRtdbExpr(node.object, ctx);
      const prop = node.property;
      if (prop === 'length') {
        if (typeof recv === 'string') return recv.length;
        throw new RtdbRuleRuntimeError("No such method/property 'length'.");
      }
      if (recv === null || recv === undefined) return null;
      return safeMemberRead(recv, prop);
    }
    case 'index': {
      const recv = evalFastRtdbExpr(node.object, ctx);
      const idx = evalFastRtdbExpr(node.index, ctx);
      if (typeof idx !== 'string' && typeof idx !== 'number') {
        throw new RtdbRuleRuntimeError('Invalid property access.');
      }
      if (recv === null || recv === undefined) return null;
      return safeMemberRead(recv, String(idx));
    }
    case 'ternary': {
      const c = evalFastRtdbExpr(node.test, ctx);
      if (typeof c !== 'boolean') throw new RtdbRuleRuntimeError('condition of ? must be boolean.');
      return c ? evalFastRtdbExpr(node.consequent, ctx) : evalFastRtdbExpr(node.alternate, ctx);
    }
    case 'array': {
      const out = new Array<unknown>(node.elements.length);
      for (let i = 0; i < node.elements.length; i++) out[i] = evalFastRtdbExpr(node.elements[i]!, ctx);
      return out;
    }
    case 'regex': {
      if (!isSupportedRegexFlags(node.flags)) throw new RtdbRuleRuntimeError(REGEX_FLAGS);
      return compileRtdbRegex(node.body, node.flags);
    }
  }
}
