// Opt-in source-location wrapper emission for standalone and shared-runtime policy modules.
// Pure standard ECMAScript; keeps default (`diagnostics: 'none'`) output completely free
// of location helpers and per-expression wrappers.
import type { SourceLoc } from '../grammar/FirestoreAST.js';
import { expressionPosition } from '../grammar/expression-positions.js';
import {
  analyzeExpr,
  canEmitStaticRecord,
  isMathNamespaceCall,
  isNumKind,
  type ExprInfo,
} from './emit-analyze.js';
import type { IRExpr } from './ir.js';

export type DiagnosticsMode = 'none' | 'source';

export interface SourceLocState {
  usedVal: boolean;
  usedTry: boolean;
}

const VAL_ONLY_HELPERS = new Set(['float', 'int', 'abs', 'sign']);

/** Resolve the 1-based policy line and column recorded for an IR expression, if any. */
export function exprLoc(expr: IRExpr): SourceLoc | undefined {
  if (expr.loc) return expr.loc;
  const pos = expressionPosition(expr);
  return pos ? { line: pos.line, col: pos.column } : undefined;
}

/** Wrap an expression that can only return a `RuleError` value (never throw a limit error). */
export function wrapLocVal(code: string, loc: SourceLoc | undefined, state: SourceLocState): string {
  if (!loc) return code;
  state.usedVal = true;
  return `_at(${code},${loc.line},${loc.col})`;
}

/** Wrap an expression that may return a `RuleError` or throw a `ResourceLimitError`. */
export function wrapLocTry(code: string, loc: SourceLoc | undefined, state: SourceLocState): string {
  if (!loc) return code;
  state.usedTry = true;
  return `_atT(${loc.line},${loc.col},()=>${code})`;
}

function mayBeString(info: ExprInfo): boolean {
  return info.kind === 'string' || info.kind === 'unknown';
}

function classifyWrap(
  e: IRExpr,
  bindings: ReadonlyMap<string, string>,
  types: ReadonlyMap<string, ExprInfo>,
  fnSummaries: ReadonlyMap<string, ExprInfo>,
): 'none' | 'val' | 'try' {
  switch (e.type) {
    case 'literal':
    case 'identifier':
    case 'isExpr':
      return 'none';
    case 'memberAccess':
      return 'val';
    case 'bracketAccess': {
      const obj = analyzeExpr(e.object, types, fnSummaries);
      return mayBeString(obj) ? 'try' : 'val';
    }
    case 'sliceAccess':
    case 'boundedOp':
      return 'try';
    case 'listLiteral':
      return e.elements.length > 4096 ? 'try' : 'none';
    case 'mapLiteral':
      return canEmitStaticRecord(e.entries) ? 'none' : 'try';
    case 'unaryOp':
      return analyzeExpr(e, types, fnSummaries).mayFail ? 'val' : 'none';
    case 'binaryOp': {
      if (e.op === '==' || e.op === '!=') return 'try';
      if (e.op === '+') {
        const li = analyzeExpr(e.left, types, fnSummaries);
        const ri = analyzeExpr(e.right, types, fnSummaries);
        if (
          !li.mayFail &&
          !ri.mayFail &&
          ((li.kind === 'float' && isNumKind(ri.kind)) || (isNumKind(li.kind) && ri.kind === 'float'))
        ) {
          return 'none';
        }
        return mayBeString(li) && mayBeString(ri) ? 'try' : 'val';
      }
      return analyzeExpr(e, types, fnSummaries).mayFail ? 'val' : 'none';
    }
    case 'inExpr':
      return analyzeExpr(e, types, fnSummaries).mayFail ? 'try' : 'none';
    case 'ternary':
      return analyzeExpr(e.condition, types, fnSummaries).kind === 'bool' ? 'none' : 'val';
    case 'methodCall':
      if (isMathNamespaceCall(e, (name) => bindings.has(name))) {
        return analyzeExpr(e, types, fnSummaries).mayFail ? 'val' : 'none';
      }
      return 'try';
    case 'functionCall':
      if (!fnSummaries.has(e.name)) {
        if (e.name === 'kind') return 'none';
        if (e.name === 'when' && e.args.length === 2) {
          return analyzeExpr(e.args[0]!, types, fnSummaries).kind === 'bool' ? 'none' : 'val';
        }
        if (VAL_ONLY_HELPERS.has(e.name)) {
          return analyzeExpr(e, types, fnSummaries).mayFail ? 'val' : 'none';
        }
      }
      return 'try';
    default:
      return 'try';
  }
}

/** Attach a source-location wrapper to an emitted expression when it can produce a runtime error. */
export function wrapExprLoc(
  e: IRExpr,
  code: string,
  bindings: ReadonlyMap<string, string>,
  types: ReadonlyMap<string, ExprInfo>,
  fnSummaries: ReadonlyMap<string, ExprInfo>,
  state: SourceLocState,
): string {
  const mode = classifyWrap(e, bindings, types, fnSummaries);
  if (mode === 'none') return code;
  const loc = exprLoc(e);
  return mode === 'try' ? wrapLocTry(code, loc, state) : wrapLocVal(code, loc, state);
}

/**
 * Emit module-scope helpers that append ` (at line L, col C)` once to `RuleError` and
 * `ResourceLimitError` instances, leaving explicit `fail()` `Error` messages and kinds untouched.
 */
export function buildSourceLocHelpers(
  ruleErrRef: string,
  limitErrRef: string | undefined,
  state: SourceLocState,
): string | undefined {
  if (!state.usedVal && !state.usedTry) return undefined;
  const isErr = limitErrRef
    ? `(v instanceof ${ruleErrRef}||v instanceof ${limitErrRef})`
    : `v instanceof ${ruleErrRef}`;
  const lines = [
    `const _LOC=/*#__PURE__*/Symbol('pyric.loc');`,
    `function _at(v,l,c){if(v!==null&&typeof v==='object'&&${isErr}&&!v[_LOC]){v[_LOC]=1;v.message+=' (at line '+l+', col '+c+')';}return v;}`,
  ];
  if (state.usedTry) {
    lines.push(`function _atT(l,c,f){try{return _at(f(),l,c);}catch(e){throw _at(e,l,c);}}`);
  }
  return lines.join('\n');
}
