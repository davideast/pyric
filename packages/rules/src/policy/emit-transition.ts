// Transition export emitter (`derive` and `judge`) with hoisted module-scope
// requirement trace metadata (eliminating repeated `rule.source` duplication)
// and configurable trace modes (`full`, `compact`, `none`).
import type { CheckedPolicyIR } from './check.js';
import type { TraceMode } from './emit-declarations.js';
import type { IRExpr, IRLetBinding } from './ir.js';

export interface TransitionCostRef {
  cost: number;
  nextId: number;
  maxTemp: number;
}

export interface TransitionEmitHooks {
  emitExpr(expr: IRExpr, scope: ReadonlyMap<string, string>, costRef: TransitionCostRef): string;
  emitLets(
    lets: readonly IRLetBinding[],
    scope: Map<string, string>,
    costRef: TransitionCostRef,
  ): string[];
  emitTempDecl?(costRef: TransitionCostRef, indent: string): string | undefined;
  createRuntime(budget: number): string;
  tick(amount: number): string;
  used(): string;
  data(expr: string): string;
  read(expr: string): string;
  exportVal(expr: string): string;
  ruleError(): string;
  limitError(): string;
  valTag(): string;
}

function buildSafeTraceHelper(valTagRef: string): string {
  return (
    `function _trSafe(x, d = 0, st = { n: 0 }) {` +
    ` if (++st.n > 512) return { $truncated: 'max-nodes' };` +
    ` if (d > 12) return { $truncated: 'max-depth' };` +
    ` if (typeof x === 'bigint') return x >= -9007199254740991n && x <= 9007199254740991n ? Number(x) : { $int64: String(x) };` +
    ` if (typeof x === 'string') return x.length > 512 ? x.slice(0, 512) + '...(truncated)' : x;` +
    ` if (typeof x === 'number') return Object.is(x, -0) ? { $float: '-0' } : Number.isFinite(x) ? x : { $float: String(x) };` +
    ` if (x === null || x === undefined) return null;` +
    ` if (typeof x === 'object') {` +
    ` const t = ${valTagRef}(x);` +
    ` if (t === 1) return { $bytes: Array.from(x.d.slice(0, 64)), size: x.d.length };` +
    ` if (t === 2) return { $timestamp: { seconds: x.s, nanos: x.n } };` +
    ` if (t === 3) return { $duration: { seconds: x.s, nanos: x.n } };` +
    ` if (t === 4) return { $set: x.items.slice(0, 64).map((v) => _trSafe(v, d + 1, st)) };` +
    ` if (Array.isArray(x)) return x.slice(0, 64).map((v) => _trSafe(v, d + 1, st));` +
    ` return Object.fromEntries(Object.keys(x).slice(0, 64).map((k) => [k, _trSafe(x[k], d + 1, st)]));` +
    ` }` +
    ` return x; }`
  );
}

const BIND_HELPER =
  `function _trBind(out, name, scope, v, line, col) {` +
  ` const rec = { name, scope };` +
  ` if (line !== undefined) rec.span = { line, col, location: line + ':' + col };` +
  ` if (v instanceof Error) rec.error = v.message; else rec.value = _trSafe(v);` +
  ` out.push(rec); }`;

function buildFailureHelpers(
  traceMode: TraceMode,
  budget: number,
  ruleErrRef: string,
  limitErrRef: string,
): string[] {
  if (traceMode === 'none') {
    return [
      `function _trCatch(m, err) {` +
        ` if (err instanceof ${ruleErrRef}) return { ok: false, requirement: m[0], location: m[1], reason: err.message };` +
        ` if (err instanceof ${limitErrRef}) return { ok: false, requirement: m[0], location: m[1], reason: err.message, fatal: true };` +
        ` return undefined; }`,
    ];
  }
  if (traceMode === 'compact') {
    return [
      `function _trFail(m, reason, outcome, fatal, bindings, used, isErr) {` +
        ` const sub = isErr ? { kind: m[4], error: reason } : { kind: m[4], value: false };` +
        ` const trace = { requirement: m[0], span: { line: m[2], col: m[3], location: m[1] }, outcome, fatal, bindings, failingSubExpression: sub, expressionUnitsUsed: used, expressionLimit: ${budget} };` +
        ` return fatal ? { ok: false, requirement: m[0], location: m[1], reason, fatal: true, trace } : { ok: false, requirement: m[0], location: m[1], reason, trace }; }`,
      `function _trCatch(m, err, bindings, used) {` +
        ` if (err instanceof ${ruleErrRef}) return _trFail(m, err.message, 'eval-error', false, bindings, used, true);` +
        ` if (err instanceof ${limitErrRef}) return _trFail(m, err.message, 'resource-limit', true, bindings, used, true);` +
        ` return undefined; }`,
    ];
  }
  return [
    `function _trFail(m, reason, outcome, fatal, bindings, used, isErr) {` +
      ` const src = m[4];` +
      ` const sub = isErr ? { source: src, kind: m[5], error: reason } : { source: src, kind: m[5], value: false };` +
      ` const trace = { requirement: m[0], span: { line: m[2], col: m[3], location: m[1] }, source: src, outcome, fatal, bindings, failingSubExpression: sub, expressionUnitsUsed: used, expressionLimit: ${budget} };` +
      ` return fatal ? { ok: false, requirement: m[0], location: m[1], reason, fatal: true, trace } : { ok: false, requirement: m[0], location: m[1], reason, trace }; }`,
    `function _trCatch(m, err, bindings, used) {` +
      ` if (err instanceof ${ruleErrRef}) return _trFail(m, err.message, 'eval-error', false, bindings, used, true);` +
      ` if (err instanceof ${limitErrRef}) return _trFail(m, err.message, 'resource-limit', true, bindings, used, true);` +
      ` return undefined; }`,
  ];
}

function emitBindingPush(
  target: string,
  scopeKind: 'derive' | 'require',
  letBinding: IRLetBinding,
  varName: string,
): string {
  const locArgs = letBinding.loc ? `,${letBinding.loc.line},${letBinding.loc.col}` : '';
  return `_trBind(${target},${JSON.stringify(letBinding.name)},${JSON.stringify(scopeKind)},${varName}${locArgs});`;
}

/** Emit module-scope transition helpers plus `derive` (when present) and `judge` exports. */
export function emitTransitionExports(
  checked: CheckedPolicyIR,
  hooks: TransitionEmitHooks,
  traceMode: TraceMode,
): { code: string[]; exports: string[] } {
  const transition = checked.program.transition!;
  const budget = checked.expressionLimit;
  const code: string[] = [];
  const exports: string[] = [];
  const keepTrace = traceMode !== 'none';

  const hasBindings =
    keepTrace &&
    ((transition.derivation?.lets.length ?? 0) > 0 ||
      transition.requirements.some((r) => r.lets.length > 0));
  if (hasBindings) {
    code.push(buildSafeTraceHelper(hooks.valTag()), BIND_HELPER);
  }
  if (transition.requirements.length > 0) {
    code.push(...buildFailureHelpers(traceMode, budget, hooks.ruleError(), hooks.limitError()));
  }

  if (transition.derivation) {
    const costRef: TransitionCostRef = { nextId: 0, cost: 1, maxTemp: 0 };
    const scope = new Map<string, string>([
      ['before', 'before'],
      ['input', 'input'],
    ]);
    const lines = hooks.emitLets(transition.derivation.lets, scope, costRef);
    if (keepTrace) {
      for (const l of transition.derivation.lets) {
        const v = scope.get(l.name)!;
        lines.push(`  if (traceBindings) ${emitBindingPush('traceBindings', 'derive', l, v)}`);
      }
    }
    lines.push(`  return ${hooks.emitExpr(transition.derivation.expr, scope, costRef)};`);
    const deriveTemps = hooks.emitTempDecl?.(costRef, '  ');
    if (deriveTemps) lines.unshift(deriveTemps);
    lines.unshift(`  ${hooks.tick(costRef.cost)};`);
    const paramList = keepTrace ? '$, before, input, traceBindings' : '$, before, input';
    code.push(`function deriveImpl(${paramList}) {\n${lines.join('\n')}\n}`);
    code.push(
      `export function derive(start) { const $ = ${hooks.createRuntime(budget)}; const before = ${hooks.data('start.before')}; const input = start.input === undefined ? Object.create(null) : ${hooks.data('start.input')}; return ${hooks.exportVal(hooks.read('deriveImpl($, before, input)'))}; }`,
    );
    exports.push('derive');
  }

  // Hoist repeated source literals across requirements when identical in `full` mode.
  const sourceCounts = new Map<string, number>();
  if (traceMode === 'full') {
    for (const rule of transition.requirements) {
      sourceCounts.set(rule.source, (sourceCounts.get(rule.source) ?? 0) + 1);
    }
  }
  const sourceVars = new Map<string, string>();
  const metaLines: string[] = [];
  for (const [src, count] of sourceCounts) {
    if (count > 1) {
      const sv = `_trS${sourceVars.size}`;
      sourceVars.set(src, sv);
      metaLines.push(`const ${sv} = ${JSON.stringify(src)};`);
    }
  }

  const ruleBlocks: string[] = [];
  for (let i = 0; i < transition.requirements.length; i++) {
    const rule = transition.requirements[i]!;
    const metaVar = `_trM${i}`;
    const line = rule.loc ? rule.loc.line : 1;
    const col = rule.loc ? rule.loc.col : 1;
    if (traceMode === 'none') {
      metaLines.push(`const ${metaVar} = [${JSON.stringify(rule.name)},${JSON.stringify(rule.location)}];`);
    } else if (traceMode === 'compact') {
      metaLines.push(
        `const ${metaVar} = [${JSON.stringify(rule.name)},${JSON.stringify(rule.location)},${line},${col},${JSON.stringify(rule.condition.type)}];`,
      );
    } else {
      const srcExpr = sourceVars.get(rule.source) ?? JSON.stringify(rule.source);
      metaLines.push(
        `const ${metaVar} = [${JSON.stringify(rule.name)},${JSON.stringify(rule.location)},${line},${col},${srcExpr},${JSON.stringify(rule.condition.type)}];`,
      );
    }

    const costRef: TransitionCostRef = { nextId: 0, cost: 1, maxTemp: 0 };
    const scope = new Map<string, string>([
      ['before', 'before'],
      ['after', 'after'],
      ['input', 'input'],
    ]);
    const stmts: string[] = [];
    const usesDer = checked.usesDerived.has(rule.name);
    if (usesDer) {
      scope.set('derived', 'derivedVal');
      const callArgs = keepTrace ? '$, before, input, deriveBindings' : '$, before, input';
      stmts.push(`      if (!hasDerived) { hasDerived = true; derivedVal = deriveImpl(${callArgs}); }`);
    }
    for (const ln of hooks.emitLets(rule.lets, scope, costRef)) stmts.push('    ' + ln);
    if (keepTrace) {
      for (const l of rule.lets) {
        stmts.push(`      ${emitBindingPush('reqBindings', 'require', l, scope.get(l.name)!)}`);
      }
    }
    const condCode = hooks.emitExpr(rule.condition, scope, costRef);
    const ruleTemps = hooks.emitTempDecl?.(costRef, '      ');
    if (ruleTemps) stmts.unshift(ruleTemps);
    stmts.unshift(`      ${hooks.tick(costRef.cost)};`);
    stmts.push(`      const ok = ${hooks.read(condCode)};`);

    if (!keepTrace) {
      stmts.push(
        `      if (ok !== true) return { ok: false, requirement: ${metaVar}[0], location: ${metaVar}[1], reason: 'Requirement failed: ' + ${metaVar}[0] };`,
      );
      ruleBlocks.push(
        `  {\n    try {\n${stmts.join('\n')}\n    } catch (err) {\n      const v = _trCatch(${metaVar}, err);\n      if (v) return v;\n      throw err;\n    }\n  }`,
      );
    } else {
      const bindingsExpr = usesDer ? '[...deriveBindings, ...reqBindings]' : '[...reqBindings]';
      const usedExpr = hooks.used();
      const reasonExpr =
        traceMode === 'compact'
          ? `'Requirement failed: ' + ${metaVar}[0]`
          : `'Requirement failed: ' + ${metaVar}[4]`;
      stmts.push(
        `      if (ok !== true) return _trFail(${metaVar}, ${reasonExpr}, 'false', false, ${bindingsExpr}, ${usedExpr}, false);`,
      );
      ruleBlocks.push(
        `  {\n    const reqBindings = [];\n    try {\n${stmts.join('\n')}\n    } catch (err) {\n      const v = _trCatch(${metaVar}, err, ${bindingsExpr}, ${usedExpr});\n      if (v) return v;\n      throw err;\n    }\n  }`,
      );
    }
  }

  if (metaLines.length > 0) code.push(metaLines.join('\n'));

  const header = transition.derivation
    ? keepTrace
      ? '  let hasDerived = false, derivedVal; const deriveBindings = [];\n'
      : '  let hasDerived = false, derivedVal;\n'
    : '';
  code.push(
    `export function judge(transition) {\n` +
      `  const $ = ${hooks.createRuntime(budget)};\n` +
      `  const before = ${hooks.data('transition.before')};\n` +
      `  const after = ${hooks.data('transition.after')};\n` +
      `  const input = transition.input === undefined ? Object.create(null) : ${hooks.data('transition.input')};\n` +
      `${header}${ruleBlocks.join('\n')}\n  return { ok: true };\n}`,
  );
  exports.push('judge');
  return { code, exports };
}
