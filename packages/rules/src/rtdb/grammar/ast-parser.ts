/**
 * Hand-written recursive-descent parser for Firebase Realtime Database rule
 * expressions. Matches the grammar in `RtdbExpr.ohm` with exact operator
 * precedence, associativity, lexical regex/string/number rules, and explicit
 * nesting and chain bounds so pathological inputs return parse errors instead
 * of overflowing the host call stack.
 */
import { MAX_BRACKET_DEPTH } from '../../grammar/bracket-scan.js';
import { unescapeRtdbStringLiteral } from './string-literal.js';

export type RtdbAstLogicalOperator = '||' | '&&';
export type RtdbAstEqualityOperator = '===' | '!==' | '==' | '!=';
export type RtdbAstComparisonOperator = '>=' | '<=' | '>' | '<';
export type RtdbAstAdditiveOperator = '+' | '-';
export type RtdbAstMultiplicativeOperator = '*' | '/' | '%';
export type RtdbAstBinaryOperator =
  | RtdbAstEqualityOperator
  | RtdbAstComparisonOperator
  | RtdbAstAdditiveOperator
  | RtdbAstMultiplicativeOperator;
export type RtdbAstUnaryOperator = '!' | '-';

export type RtdbAstNode =
  | {
      readonly type: 'ternary';
      readonly test: RtdbAstNode;
      readonly consequent: RtdbAstNode;
      readonly alternate: RtdbAstNode;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly type: 'logical';
      readonly operator: RtdbAstLogicalOperator;
      readonly terms: readonly RtdbAstNode[];
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly type: 'binary';
      readonly operator: RtdbAstBinaryOperator;
      readonly left: RtdbAstNode;
      readonly right: RtdbAstNode;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly type: 'unary';
      readonly operator: RtdbAstUnaryOperator;
      readonly argument: RtdbAstNode;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly type: 'call';
      readonly receiver: RtdbAstNode;
      readonly method: string;
      readonly args: readonly RtdbAstNode[];
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly type: 'member';
      readonly object: RtdbAstNode;
      readonly property: string;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly type: 'index';
      readonly object: RtdbAstNode;
      readonly index: RtdbAstNode;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly type: 'paren';
      readonly expression: RtdbAstNode;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly type: 'array';
      readonly elements: readonly RtdbAstNode[];
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly type: 'string';
      readonly raw: string;
      readonly value: string;
      /** True if the inner body contains any `\n` or `\r` (escaped or unescaped). */
      readonly hasRawNewline: boolean;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly type: 'number';
      readonly raw: string;
      readonly value: number;
      readonly kind: 'int' | 'float' | 'exp';
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly type: 'regex';
      readonly raw: string;
      readonly body: string;
      readonly flags: string;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly type: 'boolean';
      readonly value: boolean;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly type: 'null';
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly type: 'identifier';
      readonly name: string;
      readonly isPathVariable: boolean;
      readonly start: number;
      readonly end: number;
    };

export interface RtdbParsedAst {
  /** Trimmed source string that every node's `start`/`end` offsets slice into. */
  readonly source: string;
  /** Root expression node. */
  readonly root: RtdbAstNode;
  /** True when any string literal contained an unescaped raw `\n` or `\r`. */
  readonly hasUnescapedRawNewline: boolean;
}

export type RtdbParseFailureReason = 'too-long' | 'too-deep' | 'chained-terms' | 'syntax';

export type RtdbExpressionMatch =
  | { readonly ok: true; readonly ast: RtdbParsedAst }
  | { readonly ok: false; readonly message: string; readonly reason: RtdbParseFailureReason };

/** The parse failure for an expression whose match or AST passes exhaust the host stack. */
export const CHAINED_TERMS_MESSAGE = 'The expression chains more terms than the rules parser reads.';

/**
 * The longest expression text, in characters, the rules parser reads. 128 Ki
 * characters holds a 2,000-term `||` chain (about 44,000 characters), which
 * production deploys (r51), several times over. The bound is this parser's.
 */
export const MAX_EXPRESSION_LENGTH = 128 * 1024;

/** The parse failure for an expression longer than {@link MAX_EXPRESSION_LENGTH}. */
export function expressionTooLongMessage(length: number): string {
  return `The expression is ${length} characters long: the rules parser reads at most ${MAX_EXPRESSION_LENGTH}, a limit of this parser, not of production.`;
}

// Explicit deterministic bounds for non-logical chains and recursive constructs
// (`||` and `&&` are stored flat and are unbounded up to MAX_EXPRESSION_LENGTH).
const MAX_BINARY_CHAIN = 2048;
const MAX_POSTFIX_CHAIN = 2048;
const MAX_UNARY_DEPTH = 512;
const MAX_TERNARY_DEPTH = 256;

const UNICODE_LETTER_RE = /^\p{L}$/u;
const UNICODE_SPACE_RE = /^\s$/;

function isAsciiDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}

function isAsciiLetter(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

/** Code-unit width of a letter at `index`, or 0 when not a letter. */
function letterStep(src: string, index: number): number {
  const c = src.charCodeAt(index);
  if (isAsciiLetter(c)) return 1;
  if (c < 128) return 0;
  const cp = src.codePointAt(index)!;
  return UNICODE_LETTER_RE.test(String.fromCodePoint(cp)) ? (cp > 0xffff ? 2 : 1) : 0;
}

/** Code-unit width of an `alnum` character at `index`, or 0 otherwise. */
function alnumStep(src: string, index: number): number {
  const c = src.charCodeAt(index);
  if (isAsciiLetter(c) || isAsciiDigit(c)) return 1;
  if (c < 128) return 0;
  return letterStep(src, index);
}

/** Code-unit width of an `identStart` (`letter | "_"`) at `index`, or 0 otherwise. */
function identStartStep(src: string, index: number): number {
  const c = src.charCodeAt(index);
  if (isAsciiLetter(c) || c === 95 /* _ */) return 1;
  if (c < 128) return 0;
  return letterStep(src, index);
}

/** Code-unit width of an `identChar` (`alnum | "_" | "$"`) at `index`, or 0 otherwise. */
function identCharStep(src: string, index: number): number {
  const c = src.charCodeAt(index);
  if (isAsciiLetter(c) || isAsciiDigit(c) || c === 95 /* _ */ || c === 36 /* $ */) return 1;
  if (c < 128) return 0;
  return letterStep(src, index);
}

class ParseAbort {
  constructor(
    readonly reason: RtdbParseFailureReason,
    readonly message: string,
  ) {}
}

class RtdbParser {
  private readonly len: number;
  private pos = 0;
  private bracketDepth = 0;
  private ternaryDepth = 0;
  private hasUnescapedRawNewline = false;

  constructor(private readonly source: string) {
    this.len = source.length;
  }

  parse(): RtdbExpressionMatch {
    if (this.len === 0) {
      return { ok: false, reason: 'syntax', message: 'Expected expression at offset 0' };
    }
    try {
      const root = this.parseTernary();
      this.skipSpace();
      if (this.pos < this.len) {
        return {
          ok: false,
          reason: 'syntax',
          message: `Unexpected character ${JSON.stringify(this.source[this.pos])} at offset ${this.pos}`,
        };
      }
      return {
        ok: true,
        ast: {
          source: this.source,
          root,
          hasUnescapedRawNewline: this.hasUnescapedRawNewline,
        },
      };
    } catch (error) {
      if (error instanceof ParseAbort) {
        return { ok: false, reason: error.reason, message: error.message };
      }
      if (error instanceof RangeError) {
        return { ok: false, reason: 'chained-terms', message: CHAINED_TERMS_MESSAGE };
      }
      throw error;
    }
  }

  private failSyntax(message: string): never {
    throw new ParseAbort('syntax', message);
  }

  private enterBracket(openOffset: number): void {
    this.bracketDepth++;
    if (this.bracketDepth > MAX_BRACKET_DEPTH) {
      throw new ParseAbort(
        'too-deep',
        `Brackets nest more than ${MAX_BRACKET_DEPTH} levels deep at offset ${openOffset}: the rules parser reads at most ${MAX_BRACKET_DEPTH}, a limit of this parser, not of production.`,
      );
    }
  }

  private skipSpace(): void {
    const src = this.source;
    const len = this.len;
    let i = this.pos;
    while (i < len) {
      const c = src.charCodeAt(i);
      if (c === 32 || (c >= 9 && c <= 13)) {
        i++;
        continue;
      }
      if (c >= 0xa0 && UNICODE_SPACE_RE.test(src[i]!)) {
        i++;
        continue;
      }
      break;
    }
    this.pos = i;
  }

  private parseTernary(): RtdbAstNode {
    const test = this.parseLogicalOr();
    this.skipSpace();
    if (this.pos < this.len && this.source.charCodeAt(this.pos) === 63 /* ? */) {
      this.ternaryDepth++;
      if (this.ternaryDepth > MAX_TERNARY_DEPTH) {
        throw new ParseAbort('chained-terms', CHAINED_TERMS_MESSAGE);
      }
      this.pos++;
      const consequent = this.parseTernary();
      this.skipSpace();
      if (this.pos >= this.len || this.source.charCodeAt(this.pos) !== 58 /* : */) {
        this.failSyntax(`Expected ':' in ternary expression at offset ${this.pos}`);
      }
      this.pos++;
      const alternate = this.parseTernary();
      this.ternaryDepth--;
      return {
        type: 'ternary',
        test,
        consequent,
        alternate,
        start: test.start,
        end: alternate.end,
      };
    }
    return test;
  }

  private parseLogicalOr(): RtdbAstNode {
    const first = this.parseLogicalAnd();
    this.skipSpace();
    if (
      this.pos + 1 >= this.len ||
      this.source.charCodeAt(this.pos) !== 124 /* | */ ||
      this.source.charCodeAt(this.pos + 1) !== 124 /* | */
    ) {
      return first;
    }
    const terms: RtdbAstNode[] = [first];
    while (
      this.pos + 1 < this.len &&
      this.source.charCodeAt(this.pos) === 124 &&
      this.source.charCodeAt(this.pos + 1) === 124
    ) {
      this.pos += 2;
      terms.push(this.parseLogicalAnd());
      this.skipSpace();
    }
    return {
      type: 'logical',
      operator: '||',
      terms,
      start: first.start,
      end: terms[terms.length - 1]!.end,
    };
  }

  private parseLogicalAnd(): RtdbAstNode {
    const first = this.parseEquality();
    this.skipSpace();
    if (
      this.pos + 1 >= this.len ||
      this.source.charCodeAt(this.pos) !== 38 /* & */ ||
      this.source.charCodeAt(this.pos + 1) !== 38 /* & */
    ) {
      return first;
    }
    const terms: RtdbAstNode[] = [first];
    while (
      this.pos + 1 < this.len &&
      this.source.charCodeAt(this.pos) === 38 &&
      this.source.charCodeAt(this.pos + 1) === 38
    ) {
      this.pos += 2;
      terms.push(this.parseEquality());
      this.skipSpace();
    }
    return {
      type: 'logical',
      operator: '&&',
      terms,
      start: first.start,
      end: terms[terms.length - 1]!.end,
    };
  }

  private parseEquality(): RtdbAstNode {
    let left = this.parseComparison();
    let chain = 0;
    const src = this.source;
    const len = this.len;
    while (true) {
      this.skipSpace();
      const i = this.pos;
      if (i + 1 >= len) break;
      const c0 = src.charCodeAt(i);
      const c1 = src.charCodeAt(i + 1);
      let operator: RtdbAstEqualityOperator | undefined;
      if (c0 === 61 /* = */ && c1 === 61 /* = */) {
        if (i + 2 < len && src.charCodeAt(i + 2) === 61) {
          operator = '===';
          this.pos = i + 3;
        } else {
          operator = '==';
          this.pos = i + 2;
        }
      } else if (c0 === 33 /* ! */ && c1 === 61 /* = */) {
        if (i + 2 < len && src.charCodeAt(i + 2) === 61) {
          operator = '!==';
          this.pos = i + 3;
        } else {
          operator = '!=';
          this.pos = i + 2;
        }
      } else {
        break;
      }
      if (++chain > MAX_BINARY_CHAIN) {
        throw new ParseAbort('chained-terms', CHAINED_TERMS_MESSAGE);
      }
      const right = this.parseComparison();
      left = { type: 'binary', operator, left, right, start: left.start, end: right.end };
    }
    return left;
  }

  private parseComparison(): RtdbAstNode {
    let left = this.parseAdditive();
    let chain = 0;
    const src = this.source;
    const len = this.len;
    while (true) {
      this.skipSpace();
      const i = this.pos;
      if (i >= len) break;
      const c0 = src.charCodeAt(i);
      let operator: RtdbAstComparisonOperator | undefined;
      if (c0 === 62 /* > */) {
        if (i + 1 < len && src.charCodeAt(i + 1) === 61 /* = */) {
          operator = '>=';
          this.pos = i + 2;
        } else {
          operator = '>';
          this.pos = i + 1;
        }
      } else if (c0 === 60 /* < */) {
        if (i + 1 < len && src.charCodeAt(i + 1) === 61 /* = */) {
          operator = '<=';
          this.pos = i + 2;
        } else {
          operator = '<';
          this.pos = i + 1;
        }
      } else {
        break;
      }
      if (++chain > MAX_BINARY_CHAIN) {
        throw new ParseAbort('chained-terms', CHAINED_TERMS_MESSAGE);
      }
      const right = this.parseAdditive();
      left = { type: 'binary', operator, left, right, start: left.start, end: right.end };
    }
    return left;
  }

  private parseAdditive(): RtdbAstNode {
    let left = this.parseMultiplicative();
    let chain = 0;
    const src = this.source;
    const len = this.len;
    while (true) {
      this.skipSpace();
      const i = this.pos;
      if (i >= len) break;
      const c = src.charCodeAt(i);
      let operator: RtdbAstAdditiveOperator | undefined;
      if (c === 43 /* + */) operator = '+';
      else if (c === 45 /* - */) operator = '-';
      else break;
      this.pos = i + 1;
      if (++chain > MAX_BINARY_CHAIN) {
        throw new ParseAbort('chained-terms', CHAINED_TERMS_MESSAGE);
      }
      const right = this.parseMultiplicative();
      left = { type: 'binary', operator, left, right, start: left.start, end: right.end };
    }
    return left;
  }

  private parseMultiplicative(): RtdbAstNode {
    let left = this.parseUnary();
    let chain = 0;
    const src = this.source;
    const len = this.len;
    while (true) {
      this.skipSpace();
      const i = this.pos;
      if (i >= len) break;
      const c = src.charCodeAt(i);
      let operator: RtdbAstMultiplicativeOperator | undefined;
      if (c === 42 /* * */) operator = '*';
      else if (c === 47 /* / */) operator = '/';
      else if (c === 37 /* % */) operator = '%';
      else break;
      this.pos = i + 1;
      if (++chain > MAX_BINARY_CHAIN) {
        throw new ParseAbort('chained-terms', CHAINED_TERMS_MESSAGE);
      }
      const right = this.parseUnary();
      left = { type: 'binary', operator, left, right, start: left.start, end: right.end };
    }
    return left;
  }

  private parseUnary(): RtdbAstNode {
    this.skipSpace();
    if (this.pos >= this.len) {
      this.failSyntax(`Unexpected end of input at offset ${this.pos}`);
    }
    const c = this.source.charCodeAt(this.pos);
    if (c !== 33 /* ! */ && c !== 45 /* - */) {
      return this.parseCall();
    }
    const ops: Array<{ op: RtdbAstUnaryOperator; start: number }> = [];
    while (this.pos < this.len) {
      const ch = this.source.charCodeAt(this.pos);
      if (ch === 33 /* ! */) {
        ops.push({ op: '!', start: this.pos });
      } else if (ch === 45 /* - */) {
        ops.push({ op: '-', start: this.pos });
      } else {
        break;
      }
      if (ops.length > MAX_UNARY_DEPTH) {
        throw new ParseAbort('chained-terms', CHAINED_TERMS_MESSAGE);
      }
      this.pos++;
      this.skipSpace();
    }
    let expr = this.parseCall();
    for (let i = ops.length - 1; i >= 0; i--) {
      const entry = ops[i]!;
      expr = {
        type: 'unary',
        operator: entry.op,
        argument: expr,
        start: entry.start,
        end: expr.end,
      };
    }
    return expr;
  }

  private parseCall(): RtdbAstNode {
    let expr = this.parsePrimary();
    let chain = 0;
    const src = this.source;
    const len = this.len;
    while (true) {
      this.skipSpace();
      const i = this.pos;
      if (i >= len) break;
      const c = src.charCodeAt(i);
      if (c === 46 /* . */) {
        if (++chain > MAX_POSTFIX_CHAIN) {
          throw new ParseAbort('chained-terms', CHAINED_TERMS_MESSAGE);
        }
        this.pos = i + 1;
        this.skipSpace();
        const ident = this.readIdentToken();
        if (ident === null) {
          this.failSyntax(`Expected identifier after '.' at offset ${this.pos}`);
        }
        this.skipSpace();
        if (this.pos < len && src.charCodeAt(this.pos) === 40 /* ( */) {
          const openOffset = this.pos;
          this.enterBracket(openOffset);
          this.pos++;
          const args = this.parseExprList(41 /* ) */);
          const end = this.pos;
          this.bracketDepth--;
          expr = {
            type: 'call',
            receiver: expr,
            method: ident.name,
            args,
            start: expr.start,
            end,
          };
        } else {
          expr = {
            type: 'member',
            object: expr,
            property: ident.name,
            start: expr.start,
            end: ident.end,
          };
        }
        continue;
      }
      if (c === 91 /* [ */) {
        if (++chain > MAX_POSTFIX_CHAIN) {
          throw new ParseAbort('chained-terms', CHAINED_TERMS_MESSAGE);
        }
        this.enterBracket(i);
        this.pos = i + 1;
        const index = this.parseTernary();
        this.skipSpace();
        if (this.pos >= len || src.charCodeAt(this.pos) !== 93 /* ] */) {
          this.failSyntax(`Expected ']' at offset ${this.pos}`);
        }
        const end = ++this.pos;
        this.bracketDepth--;
        expr = {
          type: 'index',
          object: expr,
          index,
          start: expr.start,
          end,
        };
        continue;
      }
      break;
    }
    return expr;
  }

  /** Parses `ListOf<Expr, ",">` and consumes the closing delimiter `closeCode`. Rejects trailing commas. */
  private parseExprList(closeCode: number): RtdbAstNode[] {
    this.skipSpace();
    if (this.pos < this.len && this.source.charCodeAt(this.pos) === closeCode) {
      this.pos++;
      return [];
    }
    const items: RtdbAstNode[] = [this.parseTernary()];
    while (true) {
      this.skipSpace();
      if (this.pos >= this.len) {
        this.failSyntax(`Expected ${JSON.stringify(String.fromCharCode(closeCode))} at offset ${this.pos}`);
      }
      const c = this.source.charCodeAt(this.pos);
      if (c === 44 /* , */) {
        this.pos++;
        items.push(this.parseTernary());
        continue;
      }
      if (c === closeCode) {
        this.pos++;
        return items;
      }
      this.failSyntax(`Expected ',' or ${JSON.stringify(String.fromCharCode(closeCode))} at offset ${this.pos}`);
    }
  }

  private parsePrimary(): RtdbAstNode {
    this.skipSpace();
    const start = this.pos;
    if (start >= this.len) {
      this.failSyntax(`Unexpected end of input at offset ${start}`);
    }
    const c = this.source.charCodeAt(start);
    if (c === 40 /* ( */) {
      this.enterBracket(start);
      this.pos = start + 1;
      const expression = this.parseTernary();
      this.skipSpace();
      if (this.pos >= this.len || this.source.charCodeAt(this.pos) !== 41 /* ) */) {
        this.failSyntax(`Expected ')' at offset ${this.pos}`);
      }
      const end = ++this.pos;
      this.bracketDepth--;
      return { type: 'paren', expression, start, end };
    }
    if (c === 91 /* [ */) {
      this.enterBracket(start);
      this.pos = start + 1;
      const elements = this.parseExprList(93 /* ] */);
      const end = this.pos;
      this.bracketDepth--;
      return { type: 'array', elements, start, end };
    }
    if (isAsciiDigit(c)) {
      return this.parseNumber();
    }
    if (c === 34 /* " */ || c === 39 /* ' */) {
      return this.parseString(c);
    }
    if (c === 47 /* / */) {
      return this.parseRegex();
    }
    const ident = this.readIdentToken();
    if (ident !== null) {
      if (!ident.isPathVariable) {
        if (ident.name === 'true') return { type: 'boolean', value: true, start: ident.start, end: ident.end };
        if (ident.name === 'false') return { type: 'boolean', value: false, start: ident.start, end: ident.end };
        if (ident.name === 'null') return { type: 'null', start: ident.start, end: ident.end };
      }
      return {
        type: 'identifier',
        name: ident.name,
        isPathVariable: ident.isPathVariable,
        start: ident.start,
        end: ident.end,
      };
    }
    this.failSyntax(`Unexpected character ${JSON.stringify(this.source[start])} at offset ${start}`);
  }

  private parseNumber(): RtdbAstNode {
    const src = this.source;
    const len = this.len;
    const start = this.pos;
    let i = start;
    while (i < len && isAsciiDigit(src.charCodeAt(i))) i++;
    let kind: 'int' | 'float' | 'exp' = 'int';
    if (i + 1 < len && src.charCodeAt(i) === 46 /* . */ && isAsciiDigit(src.charCodeAt(i + 1))) {
      kind = 'float';
      i += 2;
      while (i < len && isAsciiDigit(src.charCodeAt(i))) i++;
    }
    if (i < len) {
      const e = src.charCodeAt(i);
      if (e === 101 /* e */ || e === 69 /* E */) {
        let j = i + 1;
        if (j < len) {
          const sign = src.charCodeAt(j);
          if (sign === 43 /* + */ || sign === 45 /* - */) j++;
        }
        const digitStart = j;
        while (j < len && isAsciiDigit(src.charCodeAt(j))) j++;
        if (j > digitStart) {
          if (kind === 'int') kind = 'exp';
          i = j;
        }
      }
    }
    this.pos = i;
    const raw = src.slice(start, i);
    const value = kind === 'int' ? Number.parseInt(raw, 10) : Number.parseFloat(raw);
    return { type: 'number', raw, value, kind, start, end: i };
  }

  private parseString(quote: number): RtdbAstNode {
    const src = this.source;
    const len = this.len;
    const start = this.pos;
    let i = start + 1;
    let hasBackslash = false;
    let hasRawNewline = false;
    while (i < len) {
      const c = src.charCodeAt(i);
      if (c === quote) {
        const end = i + 1;
        this.pos = end;
        const raw = src.slice(start, end);
        const value = hasBackslash ? unescapeRtdbStringLiteral(raw) : src.slice(start + 1, i);
        return { type: 'string', raw, value, hasRawNewline, start, end };
      }
      if (c === 92 /* \ */) {
        if (i + 1 >= len) {
          this.failSyntax(`Unterminated string escape at offset ${i}`);
        }
        const escaped = src.charCodeAt(i + 1);
        if (escaped === 10 || escaped === 13) {
          hasRawNewline = true;
        }
        hasBackslash = true;
        i += 2;
        continue;
      }
      if (c === 10 || c === 13) {
        hasRawNewline = true;
        this.hasUnescapedRawNewline = true;
      }
      i++;
    }
    this.failSyntax(`Unterminated string literal at offset ${start}`);
  }

  private parseRegex(): RtdbAstNode {
    const src = this.source;
    const len = this.len;
    const start = this.pos;
    let i = start + 1;
    const bodyStart = i;
    let chars = 0;
    while (i < len) {
      const c = src.charCodeAt(i);
      if (c === 47 /* / */) break;
      if (c === 10 /* \n */) {
        this.failSyntax(`Unterminated regular expression literal at offset ${start}`);
      }
      if (c === 92 /* \ */) {
        if (i + 1 >= len) {
          this.failSyntax(`Unterminated regular expression escape at offset ${i}`);
        }
        i += 2;
        chars++;
        continue;
      }
      if (c === 91 /* [ */) {
        const afterClass = this.scanRegexClass(i);
        if (afterClass === -1) {
          this.failSyntax(`Unterminated character class in regular expression at offset ${i}`);
        }
        i = afterClass;
        chars++;
        continue;
      }
      i++;
      chars++;
    }
    if (chars === 0 || i >= len || src.charCodeAt(i) !== 47 /* / */) {
      this.failSyntax(`Invalid regular expression literal at offset ${start}`);
    }
    const bodyEnd = i;
    i++;
    const flagsStart = i;
    while (i < len) {
      const step = alnumStep(src, i);
      if (step === 0) break;
      i += step;
    }
    this.pos = i;
    return {
      type: 'regex',
      raw: src.slice(start, i),
      body: src.slice(bodyStart, bodyEnd),
      flags: src.slice(flagsStart, i),
      start,
      end: i,
    };
  }

  private scanRegexClass(open: number): number {
    const src = this.source;
    const len = this.len;
    const bodyStart = open + 1;
    // Branch 1 (`leadingClose`): "^"? "]" regexClassChar* &"]"
    let j = bodyStart;
    if (j < len && src.charCodeAt(j) === 94 /* ^ */) j++;
    if (j < len && src.charCodeAt(j) === 93 /* ] */) {
      const after = this.scanRegexClassChars(j + 1);
      if (after < len && src.charCodeAt(after) === 93 /* ] */) {
        return after + 1;
      }
    }
    // Branch 2 (`normal`): regexClassChar*
    const after = this.scanRegexClassChars(bodyStart);
    if (after < len && src.charCodeAt(after) === 93 /* ] */) {
      return after + 1;
    }
    return -1;
  }

  private scanRegexClassChars(start: number): number {
    const src = this.source;
    const len = this.len;
    let i = start;
    while (i < len) {
      const c = src.charCodeAt(i);
      if (c === 93 /* ] */ || c === 10 /* \n */) break;
      if (c === 92 /* \ */) {
        if (i + 1 >= len) return len;
        i += 2;
        continue;
      }
      i++;
    }
    return i;
  }

  private readIdentToken(): { name: string; isPathVariable: boolean; start: number; end: number } | null {
    const src = this.source;
    const len = this.len;
    const start = this.pos;
    if (start >= len) return null;
    let i = start;
    const isPathVariable = src.charCodeAt(i) === 36 /* $ */;
    if (isPathVariable) i++;
    if (i >= len) return null;
    const firstStep = identStartStep(src, i);
    if (firstStep === 0) return null;
    i += firstStep;
    while (i < len) {
      const step = identCharStep(src, i);
      if (step === 0) break;
      i += step;
    }
    this.pos = i;
    return { name: src.slice(start, i), isPathVariable, start, end: i };
  }
}

/** Parse trimmed RTDB rule expression text into a shared typed AST. */
export function parseRtdbAst(raw: string): RtdbExpressionMatch {
  const source = raw.trim();
  if (source.length > MAX_EXPRESSION_LENGTH) {
    return { ok: false, reason: 'too-long', message: expressionTooLongMessage(source.length) };
  }
  return new RtdbParser(source).parse();
}
