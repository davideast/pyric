import { CHAINED_TERMS_MESSAGE } from '../expression-engine.js';
import type { RuleError, RuleLint } from '../types.js';
import type { RtdbExpressionTree } from './expression-tree.js';
import { evalFastRtdbExpr } from './fast-eval.js';
import type { FastExpr } from './fast-parser.js';
import { RtdbRuleRuntimeError } from './data-snapshot.js';
import { rtdbRegexError } from './regex.js';
import type { EvalContext } from './simulator.js';
import {
  REGEX_FLAGS,
  isSupportedRegexFlags,
  operandMessage,
  unknownVariableMessage,
  type TypedOperator,
} from './type-rules.js';
import {
  AUTH_INDEX_OPERANDS,
  BOOLEAN_OPERANDS,
  NUMERIC_OPERANDS,
  ROOT_VARIABLES,
  binaryResult,
  memberOf,
  operandsOf,
  ternaryResult,
  typeError,
  type RtdbStaticType,
  type RtdbTypedValue,
} from './types.js';

interface ValidateContext {
  errors: RuleError[];
  context: 'read' | 'write' | 'validate';
  pathVars: Set<string>;
}

const ERROR_VAL: RtdbTypedValue = { type: 'Error' };
const EMPTY_CTX = {} as EvalContext;
const PATH_VARIABLE_RE = /^\$[A-Za-z_]\w*$/;
const RULE_EXPRESSION_ROOT_RE = /^(?:auth|data|newData|root|query)(?:\.|\[)/;

// Reuse immutable RtdbTypedValue wrappers for common primitive types.
const TYPED_CACHE: Record<RtdbStaticType, RtdbTypedValue> = {
  Boolean: { type: 'Boolean' },
  Number: { type: 'Number' },
  String: { type: 'String' },
  Null: { type: 'Null' },
  Regex: { type: 'Regex' },
  Array: { type: 'Array' },
  Snapshot: { type: 'Snapshot' },
  NullableSnapshot: { type: 'NullableSnapshot' },
  SnapshotMethod: { type: 'SnapshotMethod' },
  Value: { type: 'Value' },
  Auth: { type: 'Auth' },
  Query: { type: 'Query' },
  QueryValue: { type: 'QueryValue' },
  Mixed: { type: 'Mixed' },
  Error: ERROR_VAL,
};

function report(ctx: ValidateContext, error: RuleError): RtdbTypedValue {
  ctx.errors.push(error);
  return ERROR_VAL;
}

function use(ctx: ValidateContext, value: RtdbTypedValue): RtdbStaticType {
  if (value.type !== 'Array') return value.type;
  report(ctx, typeError('UNEXPECTED_ARRAY', 'Unexpected array literal.'));
  return 'Error';
}

function literalStringOf(node: FastExpr): string | undefined {
  let cur = node;
  while (cur.kind === 'paren') cur = cur.inner;
  return cur.kind === 'string' ? cur.value : undefined;
}

function propertyOf(ctx: ValidateContext, receiver: RtdbTypedValue, name: string): RtdbTypedValue {
  const member = memberOf(use(ctx, receiver), name);
  if (member.kind === 'error') return member.error ? report(ctx, member.error) : ERROR_VAL;
  return TYPED_CACHE[member.kind === 'method' ? 'SnapshotMethod' : member.type];
}

function typeOfFast(node: FastExpr, ctx: ValidateContext): RtdbTypedValue {
  switch (node.kind) {
    case 'boolean': return TYPED_CACHE.Boolean;
    case 'number': return TYPED_CACHE.Number;
    case 'string': return TYPED_CACHE.String;
    case 'null': return TYPED_CACHE.Null;
    case 'paren': return typeOfFast(node.inner, ctx);
    case 'regex': {
      const bodyError = rtdbRegexError(node.body);
      if (bodyError !== null) return report(ctx, typeError('INVALID_REGEX', bodyError));
      if (!isSupportedRegexFlags(node.flags)) return report(ctx, typeError('INVALID_REGEX', REGEX_FLAGS));
      return TYPED_CACHE.Regex;
    }
    case 'ident': {
      const name = node.name;
      if (node.isDollar) {
        if (ctx.pathVars.has(name.slice(1))) return TYPED_CACHE.String;
        return report(ctx, typeError('UNKNOWN_IDENTIFIER', unknownVariableMessage(name)));
      }
      if (name === 'newData' && ctx.context === 'read') {
        return report(ctx, typeError('NEWDATA_IN_READ', 'newData is invalid in .read expressions.'));
      }
      const rootType = ROOT_VARIABLES.get(name);
      if (!rootType) return report(ctx, typeError('UNKNOWN_IDENTIFIER', unknownVariableMessage(name)));
      return TYPED_CACHE[rootType];
    }
    case 'logical': {
      const terms = node.terms;
      let leftType = use(ctx, typeOfFast(terms[0]!, ctx));
      for (let i = 1; i < terms.length; i++) {
        const rightType = use(ctx, typeOfFast(terms[i]!, ctx));
        if (!BOOLEAN_OPERANDS.has(leftType)) {
          leftType = report(ctx, typeError('INVALID_OPERAND', `Left operand of ${node.op} must be boolean.`)).type;
        } else if (!BOOLEAN_OPERANDS.has(rightType)) {
          leftType = report(ctx, typeError('INVALID_OPERAND', `Right operand of ${node.op} must be boolean.`)).type;
        } else {
          leftType = leftType === 'Error' || rightType === 'Error' ? 'Error' : 'Boolean';
        }
      }
      return TYPED_CACHE[leftType];
    }
    case 'binary': {
      const leftType = use(ctx, typeOfFast(node.left, ctx));
      const rightType = use(ctx, typeOfFast(node.right, ctx));
      const accepted = operandsOf(node.op);
      if (!accepted.has(leftType)) return report(ctx, typeError('INVALID_OPERAND', operandMessage(node.op, 'left')));
      if (!accepted.has(rightType)) return report(ctx, typeError('INVALID_OPERAND', operandMessage(node.op, 'right')));
      return TYPED_CACHE[binaryResult(node.op, leftType, rightType)];
    }
    case 'unary': {
      const t = use(ctx, typeOfFast(node.arg, ctx));
      if (node.op === '!') {
        if (!BOOLEAN_OPERANDS.has(t)) return report(ctx, typeError('INVALID_OPERAND', '! only operates on booleans.'));
        return t === 'Error' ? ERROR_VAL : TYPED_CACHE.Boolean;
      }
      if (!NUMERIC_OPERANDS.has(t)) return report(ctx, typeError('INVALID_OPERAND', '- only operates on numbers.'));
      return t === 'Error' ? ERROR_VAL : TYPED_CACHE.Number;
    }
    case 'ternary': {
      const condType = use(ctx, typeOfFast(node.test, ctx));
      const consType = use(ctx, typeOfFast(node.consequent, ctx));
      const altType = use(ctx, typeOfFast(node.alternate, ctx));
      if (!BOOLEAN_OPERANDS.has(condType)) {
        return report(ctx, typeError('INVALID_OPERAND', 'condition of ? must be boolean.'));
      }
      if (consType === 'Error' || altType === 'Error') return ERROR_VAL;
      return TYPED_CACHE[ternaryResult(consType, altType)];
    }
    case 'call': {
      const receiverType = use(ctx, typeOfFast(node.receiver, ctx));
      const argc = node.args.length;
      const argValues = new Array<RtdbTypedValue>(argc);
      for (let i = 0; i < argc; i++) argValues[i] = typeOfFast(node.args[i]!, ctx);
      const member = memberOf(receiverType, node.method);
      if (member.kind === 'error') return member.error ? report(ctx, member.error) : ERROR_VAL;
      if (member.kind === 'property') {
        return report(
          ctx,
          typeError('NOT_A_FUNCTION', 'Type error: Function call on target that is not a function.'),
        );
      }
      const isHasChildren = node.method === 'hasChildren';
      let hasErr = false;
      for (let i = 0; i < argc; i++) {
        const v = argValues[i]!;
        const c = isHasChildren ? v : TYPED_CACHE[use(ctx, v)];
        argValues[i] = c;
        if (c.type === 'Error') hasErr = true;
      }
      if (hasErr) return ERROR_VAL;
      const failure = member.method.check(node.method, argValues);
      return failure ? report(ctx, failure) : TYPED_CACHE[member.method.returns];
    }
    case 'member':
      return propertyOf(ctx, typeOfFast(node.object, ctx), node.property);
    case 'index': {
      const receiverValue = typeOfFast(node.object, ctx);
      const literalName = literalStringOf(node.index);
      if (literalName !== undefined) return propertyOf(ctx, receiverValue, literalName);
      const receiverType = use(ctx, receiverValue);
      const indexType = use(ctx, typeOfFast(node.index, ctx));
      if (receiverType === 'Error' || indexType === 'Error') return ERROR_VAL;
      if (receiverType === 'Auth') {
        if (!AUTH_INDEX_OPERANDS.has(indexType)) {
          return report(ctx, typeError('INVALID_PROPERTY_ACCESS', "Invalid property access on 'auth' object."));
        }
        return TYPED_CACHE.Auth;
      }
      return report(ctx, typeError('INVALID_PROPERTY_ACCESS', 'Invalid property access.'));
    }
    case 'array': {
      const elements = new Array<RtdbStaticType>(node.elements.length);
      for (let i = 0; i < node.elements.length; i++) {
        elements[i] = use(ctx, typeOfFast(node.elements[i]!, ctx));
      }
      return { type: 'Array', elements };
    }
  }
}

/** Static type-check over a `FastExpr`, matching `validateExpression` exactly. */
export function validateFastRtdbExpr(
  ast: FastExpr,
  context: 'read' | 'write' | 'validate',
  pathVariables: readonly string[] = [],
): RuleError[] {
  const pathVars = new Set<string>();
  for (let i = 0; i < pathVariables.length; i++) {
    const v = pathVariables[i]!;
    pathVars.add(v.startsWith('$') ? v.slice(1) : v);
  }
  const ctx: ValidateContext = { errors: [], context, pathVars };
  let result: RtdbStaticType;
  try {
    result = use(ctx, typeOfFast(ast, ctx));
  } catch (error) {
    if (error instanceof RangeError) return [typeError('PARSE_ERROR', CHAINED_TERMS_MESSAGE)];
    throw error;
  }
  if (!BOOLEAN_OPERANDS.has(result)) {
    report(ctx, typeError('NOT_BOOLEAN', 'Expression must evaluate to a boolean.'));
  }
  return ctx.errors;
}

function isComparisonOp(op: TypedOperator): boolean {
  return op === '===' || op === '!==' || op === '==' || op === '!=' ||
    op === '>=' || op === '<=' || op === '>' || op === '<';
}

function isArithmeticOp(op: TypedOperator): boolean {
  return op === '+' || op === '-' || op === '*' || op === '/' || op === '%';
}

function isDataSnapshot(node: FastExpr): boolean {
  let cur = node;
  for (;;) {
    if (cur.kind === 'paren') {
      cur = cur.inner;
      continue;
    }
    if (cur.kind === 'ident') return cur.name === 'data';
    if (cur.kind === 'call' && (cur.method === 'parent' || cur.method === 'child')) {
      cur = cur.receiver;
      continue;
    }
    return false;
  }
}

function isNumberLiteral(node: FastExpr): boolean {
  switch (node.kind) {
    case 'paren': return isNumberLiteral(node.inner);
    case 'unary': return node.op === '-' && isNumberLiteral(node.arg);
    case 'binary': return isArithmeticOp(node.op) && isNumberLiteral(node.left) && isNumberLiteral(node.right);
    case 'number': return Number.isFinite(node.value);
    default: return false;
  }
}

function isLiteral(node: FastExpr): boolean {
  switch (node.kind) {
    case 'paren': return isLiteral(node.inner);
    case 'unary': return node.op === '-' && isNumberLiteral(node.arg);
    case 'binary': return isArithmeticOp(node.op) && isNumberLiteral(node.left) && isNumberLiteral(node.right);
    case 'number': return Number.isFinite(node.value);
    case 'string':
    case 'boolean':
    case 'null':
      return true;
    default:
      return false;
  }
}

function looksLikeRuleRef(value: string): boolean {
  return value === 'now' || PATH_VARIABLE_RE.test(value) || RULE_EXPRESSION_ROOT_RE.test(value);
}

function constantComparisonValue(
  node: Extract<FastExpr, { kind: 'binary' }>,
): boolean | undefined {
  if (!isLiteral(node.left) || !isLiteral(node.right)) return undefined;
  try {
    const l = evalFastRtdbExpr(node.left, EMPTY_CTX);
    const r = evalFastRtdbExpr(node.right, EMPTY_CTX);
    if ((typeof l === 'number' && !Number.isFinite(l)) || (typeof r === 'number' && !Number.isFinite(r))) {
      return undefined;
    }
    return evalFastRtdbExpr(node, EMPTY_CTX) === true;
  } catch (error) {
    if (error instanceof RtdbRuleRuntimeError) return undefined;
    throw error;
  }
}

function literalBooleanOf(node: FastExpr): boolean | undefined {
  let cur = node;
  while (cur.kind === 'paren') cur = cur.inner;
  if (cur.kind === 'boolean') return cur.value;
  if (cur.kind === 'binary' && isComparisonOp(cur.op)) return constantComparisonValue(cur);
  return undefined;
}

/** Lint a `FastExpr`, matching `lintExpression` exactly without re-parsing. */
export function lintFastRtdbExpr(
  ast: FastExpr,
  context: 'read' | 'write' | 'validate',
  source: string,
): RuleLint[] {
  const warnings: RuleLint[] = [];
  const constantComparisons: Array<{ source: string; value: boolean }> = [];
  let hasData = false;
  let hasNewData = false;
  let hasDataChildAccess = false;

  const visit = (node: FastExpr): void => {
    switch (node.kind) {
      case 'ident':
        if (node.name === 'data') hasData = true;
        else if (node.name === 'newData') hasNewData = true;
        return;
      case 'logical':
        for (let i = 0; i < node.terms.length; i++) visit(node.terms[i]!);
        return;
      case 'binary': {
        visit(node.left);
        visit(node.right);
        if (!isComparisonOp(node.op)) return;
        const leftLit = isLiteral(node.left);
        const rightLit = isLiteral(node.right);
        if (leftLit && rightLit) {
          const val = constantComparisonValue(node);
          if (val !== undefined) {
            constantComparisons.push({ source: source.slice(node.start, node.end), value: val });
          }
          return;
        }
        if (leftLit === rightLit) return;
        const litNode = leftLit ? node.left : node.right;
        const unquoted = literalStringOf(litNode);
        if (unquoted !== undefined && looksLikeRuleRef(unquoted)) {
          const text = source.slice(node.start, node.end);
          warnings.push({
            code: 'QUOTED_REFERENCE',
            message: `Comparison ${text} quotes '${unquoted}' as a string literal; it compares against the literal text '${unquoted}' rather than evaluating ${unquoted}.`,
          });
        }
        return;
      }
      case 'unary':
        visit(node.arg);
        return;
      case 'paren':
        visit(node.inner);
        return;
      case 'ternary':
        visit(node.test);
        visit(node.consequent);
        visit(node.alternate);
        return;
      case 'call':
        visit(node.receiver);
        for (let i = 0; i < node.args.length; i++) visit(node.args[i]!);
        if (node.method === 'child' && isDataSnapshot(node.receiver)) hasDataChildAccess = true;
        return;
      case 'member':
        visit(node.object);
        return;
      case 'index':
        visit(node.object);
        visit(node.index);
        return;
      case 'array':
        for (let i = 0; i < node.elements.length; i++) visit(node.elements[i]!);
        return;
      default:
        return;
    }
  };

  try {
    visit(ast);
    const literal = context === 'validate' ? undefined : literalBooleanOf(ast);
    if (literal === true) {
      warnings.push({ code: 'HARDCODED_TRUE', message: 'Rule expression is hardcoded to true' });
    } else if (literal === false) {
      warnings.push({ code: 'HARDCODED_FALSE', message: 'Rule expression is hardcoded to false' });
    } else {
      for (let i = 0; i < constantComparisons.length; i++) {
        const entry = constantComparisons[i]!;
        warnings.push({ code: 'CONSTANT_COMPARISON', message: `Comparison ${entry.source} is always ${entry.value}.` });
      }
    }
  } catch (error) {
    if (error instanceof RangeError) return [{ code: 'PARSE_ERROR', message: CHAINED_TERMS_MESSAGE }];
    if (error instanceof SyntaxError) return [{ code: 'PARSE_ERROR', message: error.message }];
    throw error;
  }

  if (context === 'write' && hasData && !hasNewData && !hasDataChildAccess) {
    warnings.push({
      code: 'DATA_IN_WRITE',
      message: "Write rule references 'data' but not 'newData'; consider using 'newData' to check incoming data",
    });
  }
  return warnings;
}

/** Convert a `FastExpr` into the public left-nested `RtdbExpressionTree`. */
export function fastExprToTree(node: FastExpr): RtdbExpressionTree {
  switch (node.kind) {
    case 'paren': return fastExprToTree(node.inner);
    case 'ternary':
      return {
        type: 'ternary',
        test: fastExprToTree(node.test),
        consequent: fastExprToTree(node.consequent),
        alternate: fastExprToTree(node.alternate),
      };
    case 'logical': {
      let tree = fastExprToTree(node.terms[0]!);
      for (let i = 1; i < node.terms.length; i++) {
        tree = { type: 'binary', operator: node.op, left: tree, right: fastExprToTree(node.terms[i]!) };
      }
      return tree;
    }
    case 'binary':
      return { type: 'binary', operator: node.op, left: fastExprToTree(node.left), right: fastExprToTree(node.right) };
    case 'unary':
      return { type: 'unary', operator: node.op, argument: fastExprToTree(node.arg) };
    case 'call':
      return {
        type: 'call',
        receiver: fastExprToTree(node.receiver),
        method: node.method,
        args: node.args.map(fastExprToTree),
      };
    case 'member':
      return { type: 'member', object: fastExprToTree(node.object), property: node.property };
    case 'index':
      return { type: 'index', object: fastExprToTree(node.object), index: fastExprToTree(node.index) };
    case 'array':
      return { type: 'array', elements: node.elements.map(fastExprToTree) };
    case 'string':
      return { type: 'string', raw: node.raw, value: node.value };
    case 'number':
      return { type: 'number', raw: node.raw };
    case 'regex':
      return { type: 'regex', raw: node.raw };
    case 'boolean':
      return { type: 'boolean', value: node.value };
    case 'null':
      return { type: 'null' };
    case 'ident':
      return { type: 'identifier', name: node.name };
  }
}
