import {
  CHAINED_TERMS_MESSAGE,
  matchRtdbExpression,
  type RtdbAstBinaryOperator,
  type RtdbAstNode,
  type RtdbParsedAst,
} from '../expression-engine.js';
import type { RuleLint } from '../types.js';
import { RtdbRuleRuntimeError, evaluateRtdbAst, type EvalContext } from './simulator.js';

interface LintContext {
  warnings: RuleLint[];
  hasData: boolean;
  hasNewData: boolean;
  hasDataChildAccess: boolean;
  /** Each comparison whose operands are both literals, with the value it always has. */
  constantComparisons: Array<{ source: string; value: boolean }>;
}

const EMPTY_CTX = {} as EvalContext;
const PATH_VARIABLE_RE = /^\$[A-Za-z_]\w*$/;
const RULE_EXPRESSION_ROOT_RE = /^(?:auth|data|newData|root|query)(?:\.|\[)/;

export function looksLikeRuleReference(value: string): boolean {
  return (
    value === 'now' ||
    PATH_VARIABLE_RE.test(value) ||
    RULE_EXPRESSION_ROOT_RE.test(value)
  );
}

type BinaryAstNode = Extract<RtdbAstNode, { type: 'binary' }>;

function isComparisonOperator(op: RtdbAstBinaryOperator): boolean {
  return (
    op === '===' ||
    op === '!==' ||
    op === '==' ||
    op === '!=' ||
    op === '>=' ||
    op === '<=' ||
    op === '>' ||
    op === '<'
  );
}

function isArithmeticOperator(op: RtdbAstBinaryOperator): boolean {
  return op === '+' || op === '-' || op === '*' || op === '/' || op === '%';
}

function unwrapParen(node: RtdbAstNode): RtdbAstNode {
  let current = node;
  while (current.type === 'paren') current = current.expression;
  return current;
}

/** Whether a receiver expression resolves a snapshot rooted at `data` (through parens, `.parent()`, `.child()`). */
function isDataSnapshot(node: RtdbAstNode): boolean {
  let current = unwrapParen(node);
  while (current.type === 'call' && (current.method === 'parent' || current.method === 'child')) {
    current = unwrapParen(current.receiver);
  }
  return current.type === 'identifier' && current.name === 'data';
}

/** Whether an expression is a finite numeric literal (through parentheses, unary `-`, and arithmetic). */
function isNumberLiteral(node: RtdbAstNode): boolean {
  const stack: RtdbAstNode[] = [node];
  while (stack.length > 0) {
    const current = unwrapParen(stack.pop()!);
    if (current.type === 'number') {
      if (!Number.isFinite(current.value)) return false;
      continue;
    }
    if (current.type === 'unary' && current.operator === '-') {
      stack.push(current.argument);
      continue;
    }
    if (current.type === 'binary' && isArithmeticOperator(current.operator)) {
      stack.push(current.right, current.left);
      continue;
    }
    return false;
  }
  return true;
}

/** Whether an expression is a literal, through parentheses (excluding regex literals and non-finite numbers). */
function isLiteral(node: RtdbAstNode): boolean {
  const current = unwrapParen(node);
  switch (current.type) {
    case 'number':
      return Number.isFinite(current.value);
    case 'string':
    case 'boolean':
    case 'null':
      return true;
    case 'regex':
      // No capture pins how a regular expression literal compares, so one is never folded.
      return false;
    case 'unary':
      return current.operator === '-' && isNumberLiteral(current.argument);
    case 'binary':
      return isArithmeticOperator(current.operator) && isNumberLiteral(current.left) && isNumberLiteral(current.right);
    default:
      return false;
  }
}

function unquotedStringLiteral(node: RtdbAstNode): string | undefined {
  if (!isLiteral(node)) return undefined;
  try {
    const evaluated = evaluateRtdbAst(node, EMPTY_CTX);
    return typeof evaluated === 'string' ? evaluated : undefined;
  } catch (error) {
    if (error instanceof RtdbRuleRuntimeError) return undefined;
    throw error;
  }
}

/**
 * The value of a comparison whose operands are both literals, evaluated as
 * the rules engine evaluates it (`==` does not convert types); undefined for
 * any other comparison.
 */
function constantValue(node: BinaryAstNode): boolean | undefined {
  if (!isLiteral(node.left) || !isLiteral(node.right)) return undefined;
  try {
    const l = evaluateRtdbAst(node.left, EMPTY_CTX);
    const r = evaluateRtdbAst(node.right, EMPTY_CTX);
    if ((typeof l === 'number' && !Number.isFinite(l)) || (typeof r === 'number' && !Number.isFinite(r))) {
      return undefined;
    }
    return evaluateRtdbAst(node, EMPTY_CTX) === true;
  } catch (error) {
    // A comparison that fails the rule when it runs, such as `null > 1`, has no constant value.
    if (error instanceof RtdbRuleRuntimeError) return undefined;
    throw error;
  }
}

function literalBoolean(node: RtdbAstNode): boolean | undefined {
  const current = unwrapParen(node);
  if (current.type === 'boolean') return current.value;
  if (current.type === 'binary' && isComparisonOperator(current.operator)) {
    return constantValue(current);
  }
  return undefined;
}

function lintComparison(node: BinaryAstNode, ctx: LintContext, source: string): void {
  const value = constantValue(node);
  const exprSource = source.slice(node.start, node.end);
  if (value !== undefined) {
    ctx.constantComparisons.push({ source: exprSource, value });
    return;
  }
  const leftIsLiteral = isLiteral(node.left);
  const rightIsLiteral = isLiteral(node.right);
  if (leftIsLiteral === rightIsLiteral) return;
  const literalNode = leftIsLiteral ? node.left : node.right;
  const unquoted = unquotedStringLiteral(literalNode);
  if (unquoted !== undefined && looksLikeRuleReference(unquoted)) {
    ctx.warnings.push({
      code: 'QUOTED_REFERENCE',
      message: `Comparison ${exprSource} quotes '${unquoted}' as a string literal; it compares against the literal text '${unquoted}' rather than evaluating ${unquoted}.`,
    });
  }
}

function lintNode(node: RtdbAstNode, ctx: LintContext, source: string): void {
  switch (node.type) {
    case 'paren':
      lintNode(node.expression, ctx, source);
      return;
    case 'ternary':
      lintNode(node.test, ctx, source);
      lintNode(node.consequent, ctx, source);
      lintNode(node.alternate, ctx, source);
      return;
    case 'logical':
      for (let i = 0; i < node.terms.length; i++) {
        lintNode(node.terms[i]!, ctx, source);
      }
      return;
    case 'binary': {
      const spine: BinaryAstNode[] = [];
      let cursor: RtdbAstNode = node;
      while (cursor.type === 'binary') {
        spine.push(cursor);
        cursor = cursor.left;
      }
      lintNode(cursor, ctx, source);
      for (let i = spine.length - 1; i >= 0; i--) {
        const step = spine[i]!;
        lintNode(step.right, ctx, source);
        if (isComparisonOperator(step.operator)) {
          lintComparison(step, ctx, source);
        }
      }
      return;
    }
    case 'unary':
      lintNode(node.argument, ctx, source);
      return;
    case 'call':
      lintNode(node.receiver, ctx, source);
      for (let i = 0; i < node.args.length; i++) {
        lintNode(node.args[i]!, ctx, source);
      }
      // Detect data.child() / data.parent()...child() / (data).child() pattern
      if (node.method === 'child' && isDataSnapshot(node.receiver)) {
        ctx.hasDataChildAccess = true;
      }
      return;
    case 'member':
      // Skip `property` — it is a property name, not a root identifier.
      lintNode(node.object, ctx, source);
      return;
    case 'index':
      lintNode(node.object, ctx, source);
      lintNode(node.index, ctx, source);
      return;
    case 'array':
      for (let i = 0; i < node.elements.length; i++) {
        lintNode(node.elements[i]!, ctx, source);
      }
      return;
    case 'identifier':
      if (node.name === 'data') ctx.hasData = true;
      if (node.name === 'newData') ctx.hasNewData = true;
      return;
    case 'string':
    case 'number':
    case 'regex':
    case 'boolean':
    case 'null':
      return;
  }
}

/** Lint an already-parsed RTDB rule expression AST without re-parsing. */
export function lintAst(
  ast: RtdbParsedAst,
  context: 'read' | 'write' | 'validate' = 'read',
): RuleLint[] {
  const ctx: LintContext = {
    warnings: [],
    hasData: false,
    hasNewData: false,
    hasDataChildAccess: false,
    constantComparisons: [],
  };

  try {
    lintNode(ast.root, ctx, ast.source);

    // A `.read` or `.write` that is a literal grants or denies every request at
    // its path. A `.validate` literal is not reported: `true` checks nothing and
    // `false` is how a ruleset rejects children it does not name (`$other`).
    const literal = context === 'validate' ? undefined : literalBoolean(ast.root);
    if (literal === true) {
      ctx.warnings.push({ code: 'HARDCODED_TRUE', message: 'Rule expression is hardcoded to true' });
    } else if (literal === false) {
      ctx.warnings.push({ code: 'HARDCODED_FALSE', message: 'Rule expression is hardcoded to false' });
    } else {
      // A comparison between two literals has one value whatever the request.
      for (const { source, value } of ctx.constantComparisons) {
        ctx.warnings.push({ code: 'CONSTANT_COMPARISON', message: `Comparison ${source} is always ${value}.` });
      }
    }
  } catch (error) {
    if (error instanceof RangeError) {
      return [{ code: 'PARSE_ERROR', message: CHAINED_TERMS_MESSAGE }];
    }
    if (error instanceof SyntaxError) {
      return [{ code: 'PARSE_ERROR', message: error.message }];
    }
    throw error;
  }

  if (context === 'write' && ctx.hasData && !ctx.hasNewData && !ctx.hasDataChildAccess) {
    ctx.warnings.push({
      code: 'DATA_IN_WRITE',
      message: "Write rule references 'data' but not 'newData'; consider using 'newData' to check incoming data",
    });
  }

  return ctx.warnings;
}

export function lintExpression(
  raw: string,
  context: 'read' | 'write' | 'validate' = 'read',
): RuleLint[] {
  const matched = matchRtdbExpression(raw);
  if (!matched.ok) {
    if (matched.reason === 'chained-terms') {
      return [{ code: 'PARSE_ERROR', message: CHAINED_TERMS_MESSAGE }];
    }
    return [];
  }
  return lintAst(matched.ast, context);
}
