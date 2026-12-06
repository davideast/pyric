import {
  CHAINED_TERMS_MESSAGE,
  MAX_EXPRESSION_LENGTH,
  expressionTooLongMessage,
  parseRtdbAst,
  type RtdbAstAdditiveOperator,
  type RtdbAstBinaryOperator,
  type RtdbAstComparisonOperator,
  type RtdbAstEqualityOperator,
  type RtdbAstLogicalOperator,
  type RtdbAstMultiplicativeOperator,
  type RtdbAstNode,
  type RtdbAstUnaryOperator,
  type RtdbExpressionMatch,
  type RtdbParseFailureReason,
  type RtdbParsedAst,
} from './grammar/ast-parser.js';
import type { RtdbRuleExpression } from './types.js';

export {
  CHAINED_TERMS_MESSAGE,
  MAX_EXPRESSION_LENGTH,
  expressionTooLongMessage,
  type RtdbAstAdditiveOperator,
  type RtdbAstBinaryOperator,
  type RtdbAstComparisonOperator,
  type RtdbAstEqualityOperator,
  type RtdbAstLogicalOperator,
  type RtdbAstMultiplicativeOperator,
  type RtdbAstNode,
  type RtdbAstUnaryOperator,
  type RtdbExpressionMatch,
  type RtdbParseFailureReason,
  type RtdbParsedAst,
};

let initialized = false;

/** Engine-internal diagnostic used to lock lazy rules-barrel initialization. */
export function isRtdbExpressionEngineInitialized(): boolean {
  return initialized;
}

/**
 * Each compiled rule's parsed AST, keyed by the `RtdbRuleExpression` instance
 * so the cache lives exactly as long as the compiled ruleset holding it without
 * adding non-serializable properties to the rule object.
 */
const ruleAstCache = new WeakMap<RtdbRuleExpression, RtdbParsedAst>();

/** Attach a parsed AST to a compiled rule expression for zero-reparse evaluation and lint facts. */
export function cacheRuleAst(rule: RtdbRuleExpression, ast: RtdbParsedAst): void {
  ruleAstCache.set(rule, ast);
}

/** Look up the previously parsed AST for a compiled rule expression, if present. */
export function getCachedRuleAst(rule: RtdbRuleExpression): RtdbParsedAst | undefined {
  return ruleAstCache.get(rule);
}

/**
 * Parse RTDB rule expression text into the shared typed AST.
 *
 * Enforces {@link MAX_EXPRESSION_LENGTH}, `MAX_BRACKET_DEPTH`, and explicit
 * chain bounds on non-logical operators and prefix/ternary runs while keeping
 * `||` and `&&` chains flat so 2,000+ term chains read without stack growth.
 */
export function matchRtdbExpression(raw: string): RtdbExpressionMatch {
  initialized = true;
  return parseRtdbAst(raw);
}
