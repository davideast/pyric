// Diagnostics for unknown and malformed `bounded.*` calls in Policy IR.
// Pure ECMAScript (no Node built-ins or external imports) so it stays
// isomorphic across Node, Bun, and browsers.
import type { SourceLoc } from '../grammar/FirestoreAST.js';
import type { BoundedOpKind } from './ir.js';

const KNOWN_BOUNDED_OP_FLAGS: Record<BoundedOpKind, true> = {
  map: true,
  flatMap: true,
  select: true,
  any: true,
  all: true,
  count: true,
  fold: true,
  append: true,
};

const KNOWN_BOUNDED_OPS = Object.keys(KNOWN_BOUNDED_OP_FLAGS) as readonly BoundedOpKind[];
const KNOWN_BOUNDED_OP_SET: ReadonlySet<string> = new Set(KNOWN_BOUNDED_OPS);
const SUPPORTED_OPS_LIST = KNOWN_BOUNDED_OPS.join(', ');
const BOUNDED_PREFIX_LEN = 'bounded.'.length;

const ALIAS_HINTS: ReadonlyMap<string, string> = new Map([
  ['filter', 'did you mean bounded.select?'],
  ['reduce', 'did you mean bounded.fold?'],
  ['some', 'did you mean bounded.any?'],
  ['every', 'did you mean bounded.all?'],
  ['concat', 'did you mean bounded.append?'],
  ['find', 'use bounded.select to filter matches (or bounded.any to test for one).'],
]);

const UNICODE_LETTER = /\p{L}/u;
const UNICODE_SPACE = /\s/;

// Stores the exact method-name SourceLoc for parsed `bounded.<name>(...)`
// methodCall nodes without adding properties to the exported IRExpr shape.
const boundedMethodLocs = new WeakMap<object, SourceLoc>();

/** Record the 1-based source location of `<name>` for a `bounded.<name>(...)` AST node. */
export function recordBoundedMethodLoc(node: object, loc: SourceLoc): void {
  boundedMethodLocs.set(node, loc);
}

/** True when `a` and `b` differ by one insert, delete, substitution, or adjacent swap. */
function isWithinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  const diff = a.length - b.length;
  if (diff < -1 || diff > 1) return false;
  if (diff === 0) {
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    if (a.slice(i + 1) === b.slice(i + 1)) return true;
    return (
      i + 1 < a.length &&
      a[i] === b[i + 1] &&
      a[i + 1] === b[i] &&
      a.slice(i + 2) === b.slice(i + 2)
    );
  }
  const shorter = diff < 0 ? a : b;
  const longer = diff < 0 ? b : a;
  let i = 0;
  while (i < shorter.length && shorter[i] === longer[i]) i++;
  return shorter.slice(i) === longer.slice(i + 1);
}

function suggestBoundedOpHint(name: string): string | undefined {
  const lower = name.toLowerCase();
  const alias = ALIAS_HINTS.get(lower);
  if (alias) return alias;
  for (const op of KNOWN_BOUNDED_OPS) {
    if (op.toLowerCase() === lower) return `did you mean bounded.${op}?`;
  }
  // Require length >= 4 on both sides so short words like `max`, `and`, or
  // `call` do not produce misleading suggestions (`map`, `any`, `all`).
  if (lower.length < 4) return undefined;
  let match: BoundedOpKind | undefined;
  for (const op of KNOWN_BOUNDED_OPS) {
    if (op.length < 4) continue;
    if (isWithinOneEdit(lower, op.toLowerCase())) {
      if (match !== undefined) return undefined;
      match = op;
    }
  }
  return match ? `did you mean bounded.${match}?` : undefined;
}

function formatLocPrefix(loc?: SourceLoc): string {
  return loc ? `Line ${loc.line}, col ${loc.col}: ` : '';
}

function formatUnknownBoundedOpError(name: string, loc?: SourceLoc): string {
  const prefix = formatLocPrefix(loc);
  const hint = suggestBoundedOpHint(name);
  if (hint) {
    return `${prefix}Unknown bounded.${name} operation; ${hint}`;
  }
  return `${prefix}Unknown bounded.${name} operation. Supported: ${SUPPORTED_OPS_LIST}.`;
}

/** Format a static-check error for an unshadowed `bounded.<name>(...)` methodCall node. */
export function formatBoundedMethodCallError(expr: { method: string; loc?: SourceLoc }): string {
  const loc =
    boundedMethodLocs.get(expr) ??
    (expr.loc ? { line: expr.loc.line, col: expr.loc.col + BOUNDED_PREFIX_LEN } : undefined);
  if (KNOWN_BOUNDED_OP_SET.has(expr.method)) {
    return `${formatLocPrefix(loc)}Invalid bounded.${expr.method} call or bound`;
  }
  return formatUnknownBoundedOpError(expr.method, loc);
}

/** Convert a UTF-16 offset to a 1-based line/column matching Ohm's getLineAndColumn. */
function offsetToLoc(source: string, offset: number): SourceLoc {
  let line = 1;
  let col = 1;
  const end = Math.min(offset, source.length);
  for (let i = 0; i < end; i++) {
    const ch = source.charCodeAt(i);
    if (ch === 10) {
      line++;
      col = 1;
    } else if (ch !== 13) {
      col++;
    }
  }
  return { line, col };
}

function isIdentStartAt(source: string, i: number): boolean {
  const ch = source.charCodeAt(i);
  if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95) return true;
  return ch > 127 && UNICODE_LETTER.test(source[i]!);
}

function isIdentCharAt(source: string, i: number): boolean {
  const ch = source.charCodeAt(i);
  if (ch >= 48 && ch <= 57) return true;
  return isIdentStartAt(source, i);
}

function isWhitespaceAt(source: string, i: number): boolean {
  const ch = source.charCodeAt(i);
  return (
    ch === 32 ||
    ch === 9 ||
    ch === 10 ||
    ch === 13 ||
    ch === 12 ||
    ch === 11 ||
    (ch > 127 && UNICODE_SPACE.test(source[i]!))
  );
}

function skipTrivia(source: string, start: number): number {
  const n = source.length;
  let i = start;
  while (i < n) {
    if (isWhitespaceAt(source, i)) {
      i++;
      continue;
    }
    if (source.charCodeAt(i) === 47 && i + 1 < n) {
      const next = source.charCodeAt(i + 1);
      if (next === 47) {
        i += 2;
        while (i < n && source.charCodeAt(i) !== 10) i++;
        continue;
      }
      if (next === 42) {
        i += 2;
        while (i + 1 < n && !(source.charCodeAt(i) === 42 && source.charCodeAt(i + 1) === 47)) i++;
        i = i + 1 < n ? i + 2 : n;
        continue;
      }
    }
    break;
  }
  return i;
}

function skipString(source: string, start: number): number {
  const n = source.length;
  const quote = source.charCodeAt(start);
  let i = start + 1;
  while (i < n) {
    const c = source.charCodeAt(i);
    // Raw LF/CR cannot appear inside a Rules string literal.
    if (c === 10 || c === 13) break;
    i++;
    if (c === 92 && i < n) {
      const next = source.charCodeAt(i);
      if (next === 10 || next === 13) break;
      i++;
      continue;
    }
    if (c === quote) break;
  }
  return i;
}

interface Token {
  kind: 'ident' | 'punct' | 'other';
  text: string;
  start: number;
  end: number;
  precededByIdentChar: boolean;
}

function readToken(source: string, from: number): Token | null {
  const start = skipTrivia(source, from);
  const n = source.length;
  if (start >= n) return null;
  const ch = source.charCodeAt(start);
  if (ch === 34 || ch === 39) {
    return { kind: 'other', text: '', start, end: skipString(source, start), precededByIdentChar: false };
  }
  if (isIdentStartAt(source, start)) {
    const precededByIdentChar = start > 0 && isIdentCharAt(source, start - 1);
    let end = start + 1;
    while (end < n && isIdentCharAt(source, end)) end++;
    return { kind: 'ident', text: source.slice(start, end), start, end, precededByIdentChar };
  }
  if (ch === 61) {
    const next = start + 1 < n ? source.charCodeAt(start + 1) : -1;
    if (next === 62) return { kind: 'punct', text: '=>', start, end: start + 2, precededByIdentChar: false };
    if (next === 61) return { kind: 'other', text: '', start, end: start + 2, precededByIdentChar: false };
    return { kind: 'punct', text: '=', start, end: start + 1, precededByIdentChar: false };
  }
  if (
    ch === 46 || // .
    ch === 40 || // (
    ch === 41 || // )
    ch === 123 || // {
    ch === 125 || // }
    ch === 91 || // [
    ch === 93 || // ]
    ch === 44 || // ,
    ch === 59 // ;
  ) {
    return { kind: 'punct', text: source[start]!, start, end: start + 1, precededByIdentChar: false };
  }
  return { kind: 'other', text: '', start, end: start + 1, precededByIdentChar: false };
}

interface UnknownBoundedCall {
  name: string;
  nameStart: number;
}

interface BraceScope {
  shadowsBounded: boolean;
  pendingLetParenDepth: number | null;
}

interface ParenFrame {
  boundedCall?: 'known' | UnknownBoundedCall;
  isFnParams: boolean;
  isForHeader: boolean;
  /** 0=start, 1=const, 2=bounded, 3=of, -1=not `for (const bounded of ...)`. */
  forState: number;
  onlyParams: boolean;
  hasBoundedParam: boolean;
  arrowShadowsBounded: boolean;
  arrowBraceDepth: number;
  arrowBracketDepth: number;
}

function advanceForHeader(frame: ParenFrame, tok: Token, standalone: boolean): void {
  if (!frame.isForHeader || frame.forState < 0 || frame.forState === 3) return;
  if (frame.forState === 0 && standalone && tok.text === 'const') frame.forState = 1;
  else if (frame.forState === 1 && standalone && tok.text === 'bounded') frame.forState = 2;
  else if (frame.forState === 2 && standalone && tok.text === 'of') frame.forState = 3;
  else frame.forState = -1;
}

/**
 * Single linear O(n) scan up to Ohm's rightmost failure position, returning
 * the innermost unshadowed unknown `bounded.<name>(` call whose span encloses
 * `failurePos` (unless an inner known `bounded.*(` call encloses it).
 */
function findUnknownBoundedCall(source: string, failurePos: number): UnknownBoundedCall | undefined {
  if (failurePos < 0) return undefined;

  const braceScopes: BraceScope[] = [{ shadowsBounded: false, pendingLetParenDepth: null }];
  const parenStack: ParenFrame[] = [];
  let arrowShadowCount = 0;
  let bracketDepth = 0;

  let prevWasDot = false;
  let prevWasIdent = false;
  let prevBoundedIdent = false;
  let prevClosedParenHadBoundedParam = false;
  let pendingBlockShadow = false;
  let fnState = 0; // 0=idle, 1=function, 2=function <name>
  let sawFor = false;
  let letState = 0; // 0=idle, 1=let, 2=let bounded

  let callState = 0; // 0=idle, 1=bounded, 2=bounded., 3=bounded.<name>
  let callName = '';
  let callNameStart = 0;
  let callShadowed = false;

  const isShadowed = (): boolean =>
    arrowShadowCount > 0 || braceScopes[braceScopes.length - 1]!.shadowsBounded;

  let pos = 0;
  while (true) {
    const tok = readToken(source, pos);
    if (!tok) break;
    pos = tok.end;

    if (tok.start > failurePos) {
      if (
        callState === 3 &&
        !callShadowed &&
        callNameStart <= failurePos &&
        tok.kind === 'punct' &&
        tok.text === '(' &&
        !KNOWN_BOUNDED_OP_SET.has(callName)
      ) {
        return { name: callName, nameStart: callNameStart };
      }
      break;
    }

    // Keep an enclosing call open when the failure sits right on its closing `)`.
    if (tok.kind === 'punct' && tok.text === ')' && tok.start >= failurePos) break;

    const standalone = tok.kind === 'ident' && !prevWasDot && !tok.precededByIdentChar;
    const isPunct = tok.kind === 'punct';
    const top = parenStack.length > 0 ? parenStack[parenStack.length - 1]! : undefined;

    if (top && !(isPunct && tok.text === ')')) {
      advanceForHeader(top, tok, standalone);
      if (top.onlyParams) {
        if (standalone) {
          if (tok.text === 'bounded') top.hasBoundedParam = true;
        } else if (!(isPunct && tok.text === ',')) {
          top.onlyParams = false;
        }
      }
    }

    let nextPendingBlockShadow = false;
    let nextClosedParenHadBoundedParam = false;
    let nextFnState = 0;
    let nextSawFor = false;
    let nextLetState = 0;
    let nextCallState = 0;

    if (isPunct && tok.text === '(') {
      let boundedCall: ParenFrame['boundedCall'];
      if (callState === 3) {
        if (KNOWN_BOUNDED_OP_SET.has(callName)) {
          boundedCall = 'known';
        } else if (!callShadowed) {
          if (callNameStart <= failurePos && failurePos <= tok.start) {
            return { name: callName, nameStart: callNameStart };
          }
          boundedCall = { name: callName, nameStart: callNameStart };
        }
      }
      const isFnParams = fnState === 2;
      parenStack.push({
        boundedCall,
        isFnParams,
        isForHeader: sawFor,
        forState: 0,
        onlyParams: isFnParams || !prevWasIdent,
        hasBoundedParam: false,
        arrowShadowsBounded: false,
        arrowBraceDepth: 0,
        arrowBracketDepth: 0,
      });
    } else if (isPunct && tok.text === ')') {
      const frame = parenStack.pop();
      if (frame) {
        if (frame.arrowShadowsBounded) arrowShadowCount--;
        const hasParam = frame.onlyParams && frame.hasBoundedParam;
        if ((frame.isFnParams && hasParam) || (frame.isForHeader && frame.forState === 3)) {
          nextPendingBlockShadow = true;
        }
        nextClosedParenHadBoundedParam = !frame.isFnParams && !frame.isForHeader && hasParam;
      }
    } else if (isPunct && tok.text === '{') {
      braceScopes.push({
        shadowsBounded: isShadowed() || pendingBlockShadow,
        pendingLetParenDepth: null,
      });
    } else if (isPunct && tok.text === '}') {
      if (braceScopes.length > 1) braceScopes.pop();
    } else if (isPunct && tok.text === '[') {
      bracketDepth++;
    } else if (isPunct && tok.text === ']') {
      if (bracketDepth > 0) bracketDepth--;
    } else if (isPunct && tok.text === '=>') {
      if (top && !top.arrowShadowsBounded && (prevBoundedIdent || prevClosedParenHadBoundedParam)) {
        top.arrowShadowsBounded = true;
        top.arrowBraceDepth = braceScopes.length;
        top.arrowBracketDepth = bracketDepth;
        arrowShadowCount++;
      }
    } else if (isPunct && tok.text === ',') {
      if (
        top &&
        top.arrowShadowsBounded &&
        top.arrowBraceDepth === braceScopes.length &&
        top.arrowBracketDepth === bracketDepth
      ) {
        top.arrowShadowsBounded = false;
        arrowShadowCount--;
      }
    } else if (isPunct && tok.text === '=') {
      if (letState === 2) {
        braceScopes[braceScopes.length - 1]!.pendingLetParenDepth = parenStack.length;
      }
    } else if (isPunct && tok.text === ';') {
      const scope = braceScopes[braceScopes.length - 1]!;
      if (scope.pendingLetParenDepth === parenStack.length) {
        scope.shadowsBounded = true;
        scope.pendingLetParenDepth = null;
      }
    } else if (isPunct && tok.text === '.') {
      if (callState === 1) nextCallState = 2;
    } else if (tok.kind === 'ident') {
      if (callState === 2) {
        nextCallState = 3;
        callName = tok.text;
        callNameStart = tok.start;
      } else if (standalone && tok.text === 'bounded') {
        nextCallState = 1;
        callShadowed = isShadowed();
      }
      if (fnState === 1 && !tok.precededByIdentChar) nextFnState = 2;
      else if (standalone && tok.text === 'function') nextFnState = 1;
      if (standalone && tok.text === 'for') nextSawFor = true;
      if (letState === 1 && standalone && tok.text === 'bounded') nextLetState = 2;
      else if (standalone && tok.text === 'let') nextLetState = 1;
    }

    prevWasDot = isPunct && tok.text === '.';
    prevWasIdent = tok.kind === 'ident';
    prevBoundedIdent = standalone && tok.text === 'bounded';
    prevClosedParenHadBoundedParam = nextClosedParenHadBoundedParam;
    pendingBlockShadow = nextPendingBlockShadow;
    fnState = nextFnState;
    sawFor = nextSawFor;
    letState = nextLetState;
    callState = nextCallState;
  }

  for (let i = parenStack.length - 1; i >= 0; i--) {
    const call = parenStack[i]!.boundedCall;
    if (call === 'known') return undefined;
    if (call) return call;
  }
  return undefined;
}

/**
 * Return a targeted diagnostic when a failed policy parse stopped at or inside
 * an unshadowed unknown `bounded.<name>(...)` call, or `undefined` to keep
 * Ohm's syntax error.
 */
export function diagnoseUnknownBoundedParseFailure(
  source: string,
  failurePos: number,
): string | undefined {
  const call = findUnknownBoundedCall(source, failurePos);
  if (!call) return undefined;
  return formatUnknownBoundedOpError(call.name, offsetToLoc(source, call.nameStart));
}
