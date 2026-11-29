// TypeScript `.d.mts` declaration stub emitters for compiled standalone policy modules
// and the opt-in shared runtime module. Pure 7-bit ASCII, strict TS (no `any`), zero external imports.
import type { CheckedPolicyIR } from './check.js';
import { SHARED_RUNTIME_EXPORTS } from './runtime-facade.js';

export type TraceMode = 'full' | 'compact' | 'none';

const TS_RESERVED_WORDS = new Set([
  'arguments', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue',
  'debugger', 'default', 'delete', 'do', 'else', 'enum', 'eval', 'export',
  'extends', 'false', 'finally', 'for', 'function', 'if', 'implements', 'import',
  'in', 'instanceof', 'interface', 'let', 'new', 'null', 'package', 'private',
  'protected', 'public', 'return', 'static', 'super', 'switch', 'this', 'throw',
  'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
]);

function formatParams(params: readonly string[]): string {
  const used = new Set<string>();
  return params
    .map((raw, idx) => {
      let name = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(raw) ? raw : `arg${idx}`;
      if (TS_RESERVED_WORDS.has(name)) name = `${name}_`;
      while (used.has(name)) name = `${name}_`;
      used.add(name);
      return `${name}: unknown`;
    })
    .join(', ');
}

function transitionDeclarationLines(hasDerive: boolean, traceMode: TraceMode): string[] {
  const lines: string[] = [];
  if (traceMode !== 'none') {
    const srcField = traceMode === 'full' ? 'source: string;' : 'source?: string;';
    lines.push(
      'export interface PolicySpan {',
      '  line: number;',
      '  col: number;',
      '  location: string;',
      '}',
      '',
      'export interface EvaluatedBindingTrace {',
      '  name: string;',
      "  scope: 'derive' | 'require';",
      '  value?: unknown;',
      '  error?: string;',
      '  span?: PolicySpan;',
      '}',
      '',
      'export interface SubExpressionTrace {',
      `  ${srcField}`,
      '  kind: string;',
      '  value?: unknown;',
      '  error?: string;',
      '}',
      '',
      'export interface PolicyFailureTrace {',
      '  requirement: string;',
      '  span: PolicySpan;',
      `  ${srcField}`,
      "  outcome: 'false' | 'eval-error' | 'resource-limit';",
      '  fatal: boolean;',
      '  bindings: EvaluatedBindingTrace[];',
      '  failingSubExpression: SubExpressionTrace;',
      '  expressionUnitsUsed: number;',
      '  expressionLimit: number;',
      '}',
      '',
    );
  }
  if (hasDerive) {
    lines.push(
      'export interface PolicyDeriveInput {',
      '  before: unknown;',
      '  input?: unknown;',
      '}',
      '',
    );
  }
  const traceField = traceMode === 'none' ? '' : '\n      trace?: PolicyFailureTrace;';
  lines.push(
    'export interface PolicyTransitionInput {',
    '  before: unknown;',
    '  after: unknown;',
    '  input?: unknown;',
    '}',
    '',
    'export type PolicyVerdict =',
    '  | { ok: true }',
    '  | {',
    '      ok: false;',
    '      requirement: string;',
    '      location: string;',
    '      reason: string;',
    `      fatal?: true;${traceField}`,
    '    };',
    '',
  );
  if (hasDerive) {
    lines.push('export declare function derive(start: PolicyDeriveInput): unknown;');
  }
  lines.push('export declare function judge(transition: PolicyTransitionInput): PolicyVerdict;');
  return lines;
}

/** Emit a strict, zero-import TypeScript `.d.mts` declaration stub matching `emitStandaloneModule`. */
export function emitStandaloneDeclarations(
  checked: CheckedPolicyIR,
  options?: { traceMode?: TraceMode },
): string {
  const traceMode = options?.traceMode ?? 'full';
  const lines: string[] = [
    '// Generated TypeScript declarations (.d.mts) for standalone @pyric/rules policy module.',
    '',
  ];
  const forceExport = checked.program.kind === 'function';
  let emittedFn = false;
  for (const { fn } of checked.functions.values()) {
    if (!forceExport && !fn.exported) continue;
    lines.push(`export declare function ${fn.name}(${formatParams(fn.parameters)}): unknown;`);
    emittedFn = true;
  }
  if (checked.program.transition) {
    if (emittedFn) lines.push('');
    lines.push(...transitionDeclarationLines(Boolean(checked.program.transition.derivation), traceMode));
  } else if (!emittedFn) {
    lines.push('export {};');
  }
  return lines.join('\n') + '\n';
}

const RUNTIME_CLASS_DECLS = new Set([
  'RuleError', 'ResourceLimitError', 'FloatVal', 'BytesVal',
  'DurationVal', 'TimestampVal', 'SetVal', 'MapDiffVal',
]);

const RUNTIME_CUSTOM_DECLS: Readonly<Record<string, string>> = {
  createBudget: 'export declare function createBudget(budget?: number): PolicyBudget;',
  used: 'export declare function used(st: PolicyBudget): number;',
  tick: 'export declare function tick(st: PolicyBudget, amount?: number): void;',
  read: 'export declare function read(value: unknown): unknown;',
  data: 'export declare function data(st: PolicyBudget, value: unknown, depth?: number): unknown;',
  exportVal: 'export declare function exportVal(st: PolicyBudget, value: unknown, depth?: number, out?: { n: number }): unknown;',
  runtime: 'export declare function runtime(budget?: number): PolicyRuntime;',
  RuleError: 'export declare class RuleError extends Error {}',
  ResourceLimitError: 'export declare class ResourceLimitError extends Error {}',
  FloatVal: 'export declare class FloatVal { v: number; constructor(v: number); }',
  BytesVal: 'export declare class BytesVal { d: Uint8Array; constructor(d: Uint8Array); size(): bigint; toHexString(): string; toBase64(): string; equals(other: unknown): boolean; cmp(other: BytesVal): number; }',
  DurationVal: 'export declare class DurationVal { s: number; n: number; constructor(sec: number, nanos: number); equals(other: unknown): boolean; cmp(other: DurationVal): number; negated(): DurationVal; }',
  TimestampVal: 'export declare class TimestampVal { s: number; n: number; constructor(sec: number, nanos: number); toMillis(): number; equals(other: unknown): boolean; cmp(other: TimestampVal): number; }',
  SetVal: 'export declare class SetVal { items: unknown[]; constructor(st: PolicyBudget, items: Iterable<unknown>); equals(st: PolicyBudget, other: unknown): boolean; has(st: PolicyBudget, el: unknown): boolean; }',
  MapDiffVal: 'export declare class MapDiffVal { before: Record<string, unknown>; after: Record<string, unknown>; constructor(before: Record<string, unknown>, after: Record<string, unknown>); addedKeys(st: PolicyBudget): SetVal; removedKeys(st: PolicyBudget): SetVal; changedKeys(st: PolicyBudget): SetVal; affectedKeys(st: PolicyBudget): SetVal; unchangedKeys(st: PolicyBudget): SetVal; }',
  valTag: 'export declare function valTag(value: unknown): number;',
};

/** Emit a strict TypeScript `.d.mts` declaration stub matching `emitSharedRuntime()`. */
export function emitSharedRuntimeDeclarations(): string {
  const lines: string[] = [
    '// Generated TypeScript declarations (.d.mts) for shared @pyric/rules policy runtime module.',
    '',
    'export interface PolicyBudget {',
    '  b: number;',
    '  r: number;',
    '  i: number;',
    '}',
    '',
    'export interface PolicyRuntime extends PolicyBudget {',
    '  tick(amount?: number): void;',
    '  used(): number;',
    '  data(value: unknown, depth?: number): unknown;',
    '  read(value: unknown): unknown;',
    '  exportVal(value: unknown, depth?: number, out?: { n: number }): unknown;',
    '  [op: string]: unknown;',
    '}',
    '',
  ];
  for (const name of SHARED_RUNTIME_EXPORTS) {
    const custom = RUNTIME_CUSTOM_DECLS[name];
    if (custom) {
      lines.push(custom);
    } else if (!RUNTIME_CLASS_DECLS.has(name)) {
      lines.push(`export declare function ${name}(...args: unknown[]): unknown;`);
    }
  }
  return lines.join('\n') + '\n';
}
