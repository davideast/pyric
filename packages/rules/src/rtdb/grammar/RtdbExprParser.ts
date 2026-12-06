import {
  CHAINED_TERMS_MESSAGE,
  matchRtdbExpression,
  type RtdbAstNode,
  type RtdbExpressionMatch,
} from '../expression-engine.js';
import type { ParsedExpression } from '../types.js';
import {
  UNTERMINATED_STRING_LITERAL,
  containsRawNewlineInRtdbString,
} from './string-literal.js';

/** Production's text for a rule that contains `=` outside `==`, `===`, `!=`, `<=` and `>=`. */
export const ASSIGNMENT_MESSAGE = 'Rule expressions may not contain assignments.';

/** Whether expression text holds a single `=` outside a string or regular expression literal. */
function containsAssignment(raw: string): boolean {
  const withoutLiterals = raw.replace(
    /'(?:\\.|[^'\\])*'?|"(?:\\.|[^"\\])*"?|\/(?:\\.|\[(?:\^?\]?)?(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-zA-Z]*/g,
    '""',
  );
  return /(^|[^=!<>])=(?!=)/.test(withoutLiterals);
}

/**
 * Unique root identifiers referenced in `root`, in left-to-right source order.
 * Skips property names on member accesses and method names on method calls.
 * Uses an explicit stack so arbitrarily flat or deep chains never grow call depth.
 */
export function extractReferencedIdentifiers(root: RtdbAstNode): string[] {
  const seen = new Set<string>();
  const stack: RtdbAstNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    switch (node.type) {
      case 'identifier':
        seen.add(node.name);
        break;
      case 'paren':
        stack.push(node.expression);
        break;
      case 'unary':
        stack.push(node.argument);
        break;
      case 'member':
        // Skip `property` — it is a member name, not a root identifier.
        stack.push(node.object);
        break;
      case 'index':
        stack.push(node.index, node.object);
        break;
      case 'binary':
        stack.push(node.right, node.left);
        break;
      case 'ternary':
        stack.push(node.alternate, node.consequent, node.test);
        break;
      case 'logical':
        for (let i = node.terms.length - 1; i >= 0; i--) {
          stack.push(node.terms[i]!);
        }
        break;
      case 'call':
        // Skip `method` — it is a method name, not a root identifier.
        for (let i = node.args.length - 1; i >= 0; i--) {
          stack.push(node.args[i]!);
        }
        stack.push(node.receiver);
        break;
      case 'array':
        for (let i = node.elements.length - 1; i >= 0; i--) {
          stack.push(node.elements[i]!);
        }
        break;
      case 'string':
      case 'number':
      case 'regex':
      case 'boolean':
      case 'null':
        break;
    }
  }
  return [...seen];
}

/** Build a {@link ParsedExpression} from an existing {@link RtdbExpressionMatch} without re-parsing. */
export function parseExpressionFromMatch(
  raw: string,
  matched: RtdbExpressionMatch,
  cachedIdentifiers?: readonly string[],
): ParsedExpression {
  if (!matched.ok) {
    let message: string;
    if (matched.reason !== 'too-long' && containsRawNewlineInRtdbString(raw)) {
      message = UNTERMINATED_STRING_LITERAL;
    } else if (matched.reason === 'syntax' && containsAssignment(raw)) {
      message = ASSIGNMENT_MESSAGE;
    } else {
      message = matched.message;
    }
    return {
      raw,
      valid: false,
      errors: [{ code: 'PARSE_ERROR', message }],
      warnings: [],
      referencedIdentifiers: [],
    };
  }

  if (matched.ast.hasUnescapedRawNewline) {
    return {
      raw,
      valid: false,
      errors: [{ code: 'PARSE_ERROR', message: UNTERMINATED_STRING_LITERAL }],
      warnings: [],
      referencedIdentifiers: [],
    };
  }

  let referencedIdentifiers: string[];
  try {
    referencedIdentifiers =
      cachedIdentifiers !== undefined
        ? [...cachedIdentifiers]
        : extractReferencedIdentifiers(matched.ast.root);
  } catch (error) {
    if (error instanceof RangeError) {
      return {
        raw,
        valid: false,
        errors: [{ code: 'PARSE_ERROR', message: CHAINED_TERMS_MESSAGE }],
        warnings: [],
        referencedIdentifiers: [],
      };
    }
    throw error;
  }

  return {
    raw,
    valid: true,
    errors: [],
    warnings: [],
    referencedIdentifiers,
  };
}

export function parseExpression(raw: string): ParsedExpression {
  return parseExpressionFromMatch(raw, matchRtdbExpression(raw));
}
