import { MAX_BRACKET_DEPTH } from '../../grammar/bracket-scan.js';
import { MAX_EXPRESSION_LENGTH, markRtdbExpressionEngineInitialized } from '../expression-engine.js';
import { unescapeRtdbStringLiteral } from './string-literal.js';
import type { TypedOperator } from './type-rules.js';

export type FastExpr =
  | { readonly kind: 'ternary'; readonly test: FastExpr; readonly consequent: FastExpr; readonly alternate: FastExpr; readonly start: number; readonly end: number }
  | { readonly kind: 'logical'; readonly op: '||' | '&&'; readonly terms: readonly FastExpr[]; readonly start: number; readonly end: number }
  | { readonly kind: 'binary'; readonly op: TypedOperator; readonly left: FastExpr; readonly right: FastExpr; readonly start: number; readonly end: number }
  | { readonly kind: 'unary'; readonly op: '!' | '-'; readonly arg: FastExpr; readonly start: number; readonly end: number }
  | { readonly kind: 'call'; readonly receiver: FastExpr; readonly method: string; readonly args: readonly FastExpr[]; readonly start: number; readonly end: number }
  | { readonly kind: 'member'; readonly object: FastExpr; readonly property: string; readonly start: number; readonly end: number }
  | { readonly kind: 'index'; readonly object: FastExpr; readonly index: FastExpr; readonly start: number; readonly end: number }
  | { readonly kind: 'paren'; readonly inner: FastExpr; readonly start: number; readonly end: number }
  | { readonly kind: 'array'; readonly elements: readonly FastExpr[]; readonly start: number; readonly end: number }
  | { readonly kind: 'number'; readonly raw: string; readonly value: number; readonly start: number; readonly end: number }
  | { readonly kind: 'string'; readonly raw: string; readonly value: string; readonly start: number; readonly end: number }
  | { readonly kind: 'regex'; readonly raw: string; readonly body: string; readonly flags: string; readonly start: number; readonly end: number }
  | { readonly kind: 'boolean'; readonly value: boolean; readonly start: number; readonly end: number }
  | { readonly kind: 'null'; readonly start: number; readonly end: number }
  | { readonly kind: 'ident'; readonly name: string; readonly isDollar: boolean; readonly start: number; readonly end: number };

export interface FastParseSuccess {
  readonly source: string;
  readonly ast: FastExpr;
}

const MAX_UNARY_DEPTH = 256;
const MAX_TERNARY_DEPTH = 128;
const MAX_CHAIN_DEPTH = 512;

function isDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}

function isIdentStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function isIdentChar(c: number): boolean {
  return isIdentStart(c) || isDigit(c) || c === 36;
}

function isAlnum(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || isDigit(c);
}

class FastRtdbParser {
  private pos = 0;
  private readonly len: number;
  private bracketDepth = 0;
  private ternaryDepth = 0;
  private failed = false;

  constructor(private readonly src: string) {
    this.len = src.length;
  }

  parse(): FastExpr | null {
    this.skipWs();
    const expr = this.parseTernary();
    if (this.failed || expr === null) return null;
    this.skipWs();
    if (this.pos !== this.len) return null;
    return expr;
  }

  private fail(): null {
    this.failed = true;
    return null;
  }

  private skipWs(): void {
    const s = this.src;
    let i = this.pos;
    const n = this.len;
    while (i < n) {
      const c = s.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13) i++;
      else break;
    }
    this.pos = i;
  }

  private enterBracket(): boolean {
    this.bracketDepth++;
    if (this.bracketDepth > MAX_BRACKET_DEPTH) {
      this.failed = true;
      return false;
    }
    return true;
  }

  private parseTernary(): FastExpr | null {
    const test = this.parseLogicalOr();
    if (test === null) return null;
    this.skipWs();
    if (this.pos < this.len && this.src.charCodeAt(this.pos) === 63) {
      if (++this.ternaryDepth > MAX_TERNARY_DEPTH) return this.fail();
      this.pos++;
      this.skipWs();
      const consequent = this.parseTernary();
      if (consequent === null) return null;
      this.skipWs();
      if (this.pos >= this.len || this.src.charCodeAt(this.pos) !== 58) return this.fail();
      this.pos++;
      this.skipWs();
      const alternate = this.parseTernary();
      if (alternate === null) return null;
      this.ternaryDepth--;
      return { kind: 'ternary', test, consequent, alternate, start: test.start, end: alternate.end };
    }
    return test;
  }

  private parseLogicalOr(): FastExpr | null {
    return this.parseLogicalChain(124, '||', () => this.parseLogicalAnd());
  }

  private parseLogicalAnd(): FastExpr | null {
    return this.parseLogicalChain(38, '&&', () => this.parseEquality());
  }

  private parseLogicalChain(code: number, op: '||' | '&&', parseTerm: () => FastExpr | null): FastExpr | null {
    const first = parseTerm();
    if (first === null) return null;
    const s = this.src;
    let terms: FastExpr[] | null = null;
    for (;;) {
      this.skipWs();
      const i = this.pos;
      if (i + 1 >= this.len || s.charCodeAt(i) !== code || s.charCodeAt(i + 1) !== code) break;
      this.pos = i + 2;
      this.skipWs();
      const next = parseTerm();
      if (next === null) return null;
      if (terms === null) terms = [first, next];
      else terms.push(next);
    }
    return terms === null ? first : { kind: 'logical', op, terms, start: first.start, end: terms[terms.length - 1]!.end };
  }

  private parseEquality(): FastExpr | null {
    let left = this.parseComparison();
    if (left === null) return null;
    const s = this.src;
    let count = 0;
    for (;;) {
      this.skipWs();
      const i = this.pos;
      if (i + 1 >= this.len) break;
      const c0 = s.charCodeAt(i);
      const c1 = s.charCodeAt(i + 1);
      if (c1 !== 61 || (c0 !== 61 && c0 !== 33)) break;
      const strict = i + 2 < this.len && s.charCodeAt(i + 2) === 61;
      const op: TypedOperator = c0 === 61 ? (strict ? '===' : '==') : (strict ? '!==' : '!=');
      this.pos = i + (strict ? 3 : 2);
      if (++count > MAX_CHAIN_DEPTH) return this.fail();
      this.skipWs();
      const right = this.parseComparison();
      if (right === null) return null;
      left = { kind: 'binary', op, left, right, start: left.start, end: right.end };
    }
    return left;
  }

  private parseComparison(): FastExpr | null {
    let left = this.parseAdditive();
    if (left === null) return null;
    const s = this.src;
    let count = 0;
    for (;;) {
      this.skipWs();
      const i = this.pos;
      if (i >= this.len) break;
      const c0 = s.charCodeAt(i);
      if (c0 !== 62 && c0 !== 60) break;
      const eq = i + 1 < this.len && s.charCodeAt(i + 1) === 61;
      const op: TypedOperator = c0 === 62 ? (eq ? '>=' : '>') : (eq ? '<=' : '<');
      this.pos = i + (eq ? 2 : 1);
      if (++count > MAX_CHAIN_DEPTH) return this.fail();
      this.skipWs();
      const right = this.parseAdditive();
      if (right === null) return null;
      left = { kind: 'binary', op, left, right, start: left.start, end: right.end };
    }
    return left;
  }

  private parseAdditive(): FastExpr | null {
    let left = this.parseMultiplicative();
    if (left === null) return null;
    const s = this.src;
    let count = 0;
    for (;;) {
      this.skipWs();
      const i = this.pos;
      if (i >= this.len) break;
      const c0 = s.charCodeAt(i);
      let op: TypedOperator | null = null;
      if (c0 === 43) op = '+';
      else if (c0 === 45) op = '-';
      else break;
      this.pos = i + 1;
      if (++count > MAX_CHAIN_DEPTH) return this.fail();
      this.skipWs();
      const right = this.parseMultiplicative();
      if (right === null) return null;
      left = { kind: 'binary', op, left, right, start: left.start, end: right.end };
    }
    return left;
  }

  private parseMultiplicative(): FastExpr | null {
    let left = this.parseUnary();
    if (left === null) return null;
    const s = this.src;
    let count = 0;
    for (;;) {
      this.skipWs();
      const i = this.pos;
      if (i >= this.len) break;
      const c0 = s.charCodeAt(i);
      let op: TypedOperator | null = null;
      if (c0 === 42) op = '*';
      else if (c0 === 47) op = '/';
      else if (c0 === 37) op = '%';
      else break;
      this.pos = i + 1;
      if (++count > MAX_CHAIN_DEPTH) return this.fail();
      this.skipWs();
      const right = this.parseUnary();
      if (right === null) return null;
      left = { kind: 'binary', op, left, right, start: left.start, end: right.end };
    }
    return left;
  }

  private parseUnary(): FastExpr | null {
    const s = this.src;
    let ops: Array<{ op: '!' | '-'; start: number }> | null = null;
    for (;;) {
      if (this.pos >= this.len) return this.fail();
      const c = s.charCodeAt(this.pos);
      if (c === 33 || c === 45) {
        const entry = { op: (c === 33 ? '!' : '-') as '!' | '-', start: this.pos };
        if (ops === null) ops = [entry];
        else {
          if (ops.length >= MAX_UNARY_DEPTH) return this.fail();
          ops.push(entry);
        }
        this.pos++;
        this.skipWs();
      } else {
        break;
      }
    }
    let expr = this.parseCall();
    if (expr === null) return null;
    if (ops !== null) {
      for (let i = ops.length - 1; i >= 0; i--) {
        const entry = ops[i]!;
        expr = { kind: 'unary', op: entry.op, arg: expr, start: entry.start, end: expr.end };
      }
    }
    return expr;
  }

  private parseCall(): FastExpr | null {
    let expr = this.parsePrimary();
    if (expr === null) return null;
    const s = this.src;
    let count = 0;
    for (;;) {
      this.skipWs();
      const i = this.pos;
      if (i >= this.len) break;
      const c = s.charCodeAt(i);
      if (c === 46) {
        if (++count > MAX_CHAIN_DEPTH) return this.fail();
        this.pos = i + 1;
        this.skipWs();
        const ident = this.readIdentText();
        if (ident === null) return this.fail();
        const nameEnd = this.pos;
        this.skipWs();
        if (this.pos < this.len && s.charCodeAt(this.pos) === 40) {
          if (!this.enterBracket()) return null;
          this.pos++;
          const args = this.parseList(41);
          if (args === null) return null;
          this.bracketDepth--;
          expr = { kind: 'call', receiver: expr, method: ident, args, start: expr.start, end: this.pos };
        } else {
          expr = { kind: 'member', object: expr, property: ident, start: expr.start, end: nameEnd };
        }
      } else if (c === 91) {
        if (++count > MAX_CHAIN_DEPTH) return this.fail();
        if (!this.enterBracket()) return null;
        this.pos = i + 1;
        this.skipWs();
        const index = this.parseTernary();
        if (index === null) return null;
        this.skipWs();
        if (this.pos >= this.len || s.charCodeAt(this.pos) !== 93) return this.fail();
        this.pos++;
        this.bracketDepth--;
        expr = { kind: 'index', object: expr, index, start: expr.start, end: this.pos };
      } else {
        break;
      }
    }
    return expr;
  }

  private parseList(closeCode: number): FastExpr[] | null {
    const items: FastExpr[] = [];
    this.skipWs();
    if (this.pos < this.len && this.src.charCodeAt(this.pos) === closeCode) {
      this.pos++;
      return items;
    }
    for (;;) {
      const item = this.parseTernary();
      if (item === null) return null;
      items.push(item);
      this.skipWs();
      if (this.pos >= this.len) return this.fail();
      const c = this.src.charCodeAt(this.pos);
      if (c === closeCode) {
        this.pos++;
        return items;
      }
      if (c !== 44) return this.fail();
      this.pos++;
      this.skipWs();
    }
  }

  private parsePrimary(): FastExpr | null {
    if (this.pos >= this.len) return this.fail();
    const s = this.src;
    const start = this.pos;
    const c = s.charCodeAt(start);
    if (c === 40) {
      if (!this.enterBracket()) return null;
      this.pos = start + 1;
      this.skipWs();
      const inner = this.parseTernary();
      if (inner === null) return null;
      this.skipWs();
      if (this.pos >= this.len || s.charCodeAt(this.pos) !== 41) return this.fail();
      this.pos++;
      this.bracketDepth--;
      return { kind: 'paren', inner, start, end: this.pos };
    }
    if (c === 91) {
      if (!this.enterBracket()) return null;
      this.pos = start + 1;
      const elements = this.parseList(93);
      if (elements === null) return null;
      this.bracketDepth--;
      return { kind: 'array', elements, start, end: this.pos };
    }
    if (c === 34 || c === 39) return this.readString(c);
    if (isDigit(c)) return this.readNumber();
    if (c === 47) return this.readRegex();
    if (c === 36 || isIdentStart(c)) {
      const isDollar = c === 36;
      const name = this.readIdentText();
      if (name === null) return this.fail();
      const end = this.pos;
      if (!isDollar) {
        if (name === 'true') return { kind: 'boolean', value: true, start, end };
        if (name === 'false') return { kind: 'boolean', value: false, start, end };
        if (name === 'null') return { kind: 'null', start, end };
      }
      return { kind: 'ident', name, isDollar, start, end };
    }
    return this.fail();
  }

  private readIdentText(): string | null {
    const s = this.src;
    const n = this.len;
    const start = this.pos;
    let i = start;
    if (i < n && s.charCodeAt(i) === 36) i++;
    if (i >= n || !isIdentStart(s.charCodeAt(i))) return null;
    i++;
    while (i < n && isIdentChar(s.charCodeAt(i))) i++;
    if (i < n && s.charCodeAt(i) >= 128) return null;
    this.pos = i;
    return s.slice(start, i);
  }

  private readNumber(): FastExpr {
    const s = this.src;
    const n = this.len;
    const start = this.pos;
    let i = start;
    while (i < n && isDigit(s.charCodeAt(i))) i++;
    let isFloat = false;
    if (i + 1 < n && s.charCodeAt(i) === 46 && isDigit(s.charCodeAt(i + 1))) {
      isFloat = true;
      i += 2;
      while (i < n && isDigit(s.charCodeAt(i))) i++;
    }
    if (i < n) {
      const ec = s.charCodeAt(i);
      if (ec === 101 || ec === 69) {
        let j = i + 1;
        if (j < n) {
          const sc = s.charCodeAt(j);
          if (sc === 43 || sc === 45) j++;
        }
        if (j < n && isDigit(s.charCodeAt(j))) {
          isFloat = true;
          i = j + 1;
          while (i < n && isDigit(s.charCodeAt(i))) i++;
        }
      }
    }
    this.pos = i;
    const raw = s.slice(start, i);
    const value = isFloat ? parseFloat(raw) : parseInt(raw, 10);
    return { kind: 'number', raw, value, start, end: i };
  }

  private readString(quote: number): FastExpr | null {
    const s = this.src;
    const n = this.len;
    const start = this.pos;
    let i = start + 1;
    let hasEscape = false;
    while (i < n) {
      const c = s.charCodeAt(i);
      if (c === 10 || c === 13) return this.fail();
      if (c === 92) {
        hasEscape = true;
        if (i + 1 >= n) return this.fail();
        const next = s.charCodeAt(i + 1);
        if (next === 10 || next === 13) return this.fail();
        i += 2;
        continue;
      }
      if (c === quote) {
        const end = i + 1;
        this.pos = end;
        const raw = s.slice(start, end);
        const value = hasEscape ? unescapeRtdbStringLiteral(raw) : s.slice(start + 1, i);
        return { kind: 'string', raw, value, start, end };
      }
      i++;
    }
    return this.fail();
  }

  private readRegex(): FastExpr | null {
    const s = this.src;
    const n = this.len;
    const start = this.pos;
    let i = start + 1;
    let inClass = false;
    const bodyStart = i;
    while (i < n) {
      const c = s.charCodeAt(i);
      if (c === 10 || c === 13) return this.fail();
      if (c === 92) {
        if (i + 1 >= n) return this.fail();
        const next = s.charCodeAt(i + 1);
        if (next === 10 || next === 13) return this.fail();
        i += 2;
        continue;
      }
      if (inClass) {
        if (c === 93) inClass = false;
        i++;
        continue;
      }
      if (c === 91) {
        inClass = true;
        i++;
        if (i < n && s.charCodeAt(i) === 94) i++;
        if (i < n && s.charCodeAt(i) === 93) return this.fail();
        continue;
      }
      if (c === 47) {
        if (i === bodyStart) return this.fail();
        const body = s.slice(bodyStart, i);
        const flagsStart = i + 1;
        let f = flagsStart;
        while (f < n && isAlnum(s.charCodeAt(f))) f++;
        if (f < n && s.charCodeAt(f) >= 128) return this.fail();
        const flags = s.slice(flagsStart, f);
        this.pos = f;
        return { kind: 'regex', raw: s.slice(start, f), body, flags, start, end: f };
      }
      i++;
    }
    return this.fail();
  }
}

/**
 * Parse a valid ASCII-syntax RTDB rule expression in a single linear pass.
 * Returns null on syntax errors, depth/length limit violations, raw line breaks
 * inside strings, or non-ASCII edge cases so callers fall back to the Ohm
 * grammar for identical diagnostics and compatibility.
 */
export function tryFastParseRtdbExpression(raw: string): FastParseSuccess | null {
  markRtdbExpressionEngineInitialized();
  const source = raw.trim();
  if (source.length === 0 || source.length > MAX_EXPRESSION_LENGTH) return null;
  const ast = new FastRtdbParser(source).parse();
  return ast === null ? null : { source, ast };
}

/** Collect unique root identifiers referenced by `ast` in source order. */
export function collectFastIdentifiers(ast: FastExpr): string[] {
  const seen = new Set<string>();
  const visit = (node: FastExpr): void => {
    switch (node.kind) {
      case 'ident':
        seen.add(node.name);
        return;
      case 'logical':
        for (let i = 0; i < node.terms.length; i++) visit(node.terms[i]!);
        return;
      case 'binary':
        visit(node.left);
        visit(node.right);
        return;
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
  visit(ast);
  return [...seen];
}
