/**
 * A typed syntax tree for RTDB rule expressions, built over the shared AST
 * parser (`RtdbExpr.ohm` grammar) the parser, validator and simulator use.
 *
 * The tree is faithful to the source: it keeps `===` apart from `==`, every
 * literal's source text, and the left-nested shape of `&&`, `||` and the other
 * left-associative operators. It drops only what cannot reach evaluation:
 * whitespace and grouping parentheses, whose effect is the shape of the tree.
 * {@link printRtdbExpressionTree} prints a tree back to expression text that
 * parses to the same tree.
 */
import {
  CHAINED_TERMS_MESSAGE,
  matchRtdbExpression,
  type RtdbAstNode,
} from '../expression-engine.js';
import {
  UNTERMINATED_STRING_LITERAL,
  containsRawNewlineInRtdbString,
} from './string-literal.js';

export type RtdbBinaryOperator =
  | '||' | '&&'
  | '===' | '!==' | '==' | '!='
  | '>=' | '<=' | '>' | '<'
  | '+' | '-'
  | '*' | '/' | '%';

export type RtdbExpressionTree =
  | { type: 'ternary'; test: RtdbExpressionTree; consequent: RtdbExpressionTree; alternate: RtdbExpressionTree }
  | { type: 'binary'; operator: RtdbBinaryOperator; left: RtdbExpressionTree; right: RtdbExpressionTree }
  | { type: 'unary'; operator: '!' | '-'; argument: RtdbExpressionTree }
  | { type: 'call'; receiver: RtdbExpressionTree; method: string; args: RtdbExpressionTree[] }
  | { type: 'member'; object: RtdbExpressionTree; property: string }
  | { type: 'index'; object: RtdbExpressionTree; index: RtdbExpressionTree }
  | { type: 'array'; elements: RtdbExpressionTree[] }
  /** `raw` is the literal's source text; `value` is the string a string literal denotes. */
  | { type: 'string'; raw: string; value: string }
  | { type: 'number'; raw: string }
  | { type: 'regex'; raw: string }
  | { type: 'boolean'; value: boolean }
  | { type: 'null' }
  | { type: 'identifier'; name: string };

export type RtdbExpressionTreeResult =
  | { ok: true; tree: RtdbExpressionTree }
  | { ok: false; message: string };

type BinaryAstNode = Extract<RtdbAstNode, { type: 'binary' }>;

/** Project an internal {@link RtdbAstNode} to the public {@link RtdbExpressionTree} shape. */
export function astToExpressionTree(node: RtdbAstNode): RtdbExpressionTree {
  switch (node.type) {
    case 'paren':
      return astToExpressionTree(node.expression);
    case 'ternary':
      return {
        type: 'ternary',
        test: astToExpressionTree(node.test),
        consequent: astToExpressionTree(node.consequent),
        alternate: astToExpressionTree(node.alternate),
      };
    case 'logical': {
      let tree = astToExpressionTree(node.terms[0]!);
      for (let i = 1; i < node.terms.length; i++) {
        tree = {
          type: 'binary',
          operator: node.operator,
          left: tree,
          right: astToExpressionTree(node.terms[i]!),
        };
      }
      return tree;
    }
    case 'binary': {
      const spine: BinaryAstNode[] = [];
      let cursor: RtdbAstNode = node;
      while (cursor.type === 'binary') {
        spine.push(cursor);
        cursor = cursor.left;
      }
      let tree = astToExpressionTree(cursor);
      for (let i = spine.length - 1; i >= 0; i--) {
        const step = spine[i]!;
        tree = {
          type: 'binary',
          operator: step.operator,
          left: tree,
          right: astToExpressionTree(step.right),
        };
      }
      return tree;
    }
    case 'unary':
      return { type: 'unary', operator: node.operator, argument: astToExpressionTree(node.argument) };
    case 'call':
      return {
        type: 'call',
        receiver: astToExpressionTree(node.receiver),
        method: node.method,
        args: node.args.map(astToExpressionTree),
      };
    case 'member':
      return { type: 'member', object: astToExpressionTree(node.object), property: node.property };
    case 'index':
      return { type: 'index', object: astToExpressionTree(node.object), index: astToExpressionTree(node.index) };
    case 'array':
      return { type: 'array', elements: node.elements.map(astToExpressionTree) };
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
    case 'identifier':
      return { type: 'identifier', name: node.name };
  }
}

/**
 * The syntax tree of one RTDB rule expression, or why it does not parse.
 * Refuses exactly what `parseExpression` refuses: text the grammar does not
 * match, brackets nested past the parser's limit, and a raw line break inside
 * a string literal.
 */
export function parseRtdbExpressionTree(raw: string): RtdbExpressionTreeResult {
  const matched = matchRtdbExpression(raw);
  if (!matched.ok) {
    if (matched.reason !== 'too-long' && containsRawNewlineInRtdbString(raw)) {
      return { ok: false, message: UNTERMINATED_STRING_LITERAL };
    }
    return { ok: false, message: matched.message };
  }
  if (matched.ast.hasUnescapedRawNewline) {
    return { ok: false, message: UNTERMINATED_STRING_LITERAL };
  }
  try {
    return { ok: true, tree: astToExpressionTree(matched.ast.root) };
  } catch (error) {
    if (error instanceof RangeError) return { ok: false, message: CHAINED_TERMS_MESSAGE };
    throw error;
  }
}

// ─── Printing ───────────────────────────────────────────────────────

/** Binding strength, loosest first, following the grammar's rule nesting. */
const PRECEDENCE = {
  ternary: 0,
  '||': 1,
  '&&': 2,
  equality: 3,
  comparison: 4,
  additive: 5,
  multiplicative: 6,
  unary: 7,
  postfix: 8,
  primary: 9,
} as const;

function binaryPrecedence(operator: RtdbBinaryOperator): number {
  switch (operator) {
    case '||': return PRECEDENCE['||'];
    case '&&': return PRECEDENCE['&&'];
    case '===': case '!==': case '==': case '!=': return PRECEDENCE.equality;
    case '>=': case '<=': case '>': case '<': return PRECEDENCE.comparison;
    case '+': case '-': return PRECEDENCE.additive;
    default: return PRECEDENCE.multiplicative;
  }
}

function precedenceOf(tree: RtdbExpressionTree): number {
  switch (tree.type) {
    case 'ternary': return PRECEDENCE.ternary;
    case 'binary': return binaryPrecedence(tree.operator);
    case 'unary': return PRECEDENCE.unary;
    case 'call': case 'member': case 'index': return PRECEDENCE.postfix;
    default: return PRECEDENCE.primary;
  }
}

/** A string literal's characters that print unescaped inside single quotes. */
const PLAIN_STRING_CHARS = /^[^'\\\u0000-\u001f\u007f\u2028\u2029]*$/;

/**
 * A string literal as `'value'` when its source has no backslash and the
 * value needs no escape, else its source text unchanged. A literal written
 * with an escape keeps its spelling: the only escapes captured are `\'`,
 * `\xHH` and a raw tab (r44-deploy-string-and-regex-probes, see
 * string-literal.ts); what production makes of `\uHHHH`, `\u{...}` or an
 * escaped ordinary character such as `\d` is not, so folding `'\d'` into
 * `'d'` or `'\u0041'` into `'A'` would claim an equivalence nobody has
 * observed.
 */
export function printRtdbStringLiteral(raw: string, value: string): string {
  return !raw.includes('\\') && PLAIN_STRING_CHARS.test(value) ? `'${value}'` : raw;
}

/**
 * Expression text for `tree`, with single spaces around binary operators and
 * only the parentheses the tree's shape needs. The text parses back to the
 * same tree. String literals written without a backslash print as
 * `'value'`, so `"a"` and `'a'` print alike; every other literal prints as
 * its source text.
 */
export function printRtdbExpressionTree(tree: RtdbExpressionTree): string {
  const wrap = (child: RtdbExpressionTree, minimum: number): string => {
    const text = printRtdbExpressionTree(child);
    return precedenceOf(child) < minimum ? `(${text})` : text;
  };
  switch (tree.type) {
    case 'ternary':
      // test is a LogicalOr; both branches are Ternary.
      return `${wrap(tree.test, PRECEDENCE['||'])} ? ${printRtdbExpressionTree(tree.consequent)} : ${printRtdbExpressionTree(tree.alternate)}`;
    case 'binary': {
      const p = binaryPrecedence(tree.operator);
      // Left-associative: the left operand may sit at the same level, the
      // right may not. A left-nested run of one operator prints in a loop, so
      // a chain of any length costs no call depth.
      const rights: RtdbExpressionTree[] = [];
      let left: RtdbExpressionTree = tree;
      while (left.type === 'binary' && left.operator === tree.operator) {
        rights.push(left.right);
        left = left.left;
      }
      let text = wrap(left, p);
      for (let i = rights.length - 1; i >= 0; i--) text += ` ${tree.operator} ${wrap(rights[i]!, p + 1)}`;
      return text;
    }
    case 'unary':
      return `${tree.operator}${wrap(tree.argument, PRECEDENCE.unary)}`;
    case 'call':
      return `${wrap(tree.receiver, PRECEDENCE.postfix)}.${tree.method}(${tree.args.map(printRtdbExpressionTree).join(', ')})`;
    case 'member':
      return `${wrap(tree.object, PRECEDENCE.postfix)}.${tree.property}`;
    case 'index':
      return `${wrap(tree.object, PRECEDENCE.postfix)}[${printRtdbExpressionTree(tree.index)}]`;
    case 'array':
      return `[${tree.elements.map(printRtdbExpressionTree).join(', ')}]`;
    case 'string':
      return printRtdbStringLiteral(tree.raw, tree.value);
    case 'number':
    case 'regex':
      return tree.raw;
    case 'boolean':
      return tree.value ? 'true' : 'false';
    case 'null':
      return 'null';
    case 'identifier':
      return tree.name;
  }
}
