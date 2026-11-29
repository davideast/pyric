// Deduplicated compile-time static record shape table for standalone and shared
// policy modules. Only targets shapes at or above V8's keyed-store fast-property
// limit (20 keys) so smaller records use fast transition trees with zero extra
// codegen, while large records use fast-mode null-prototype-chain constructors
// (`_S<n>`) and ES object-literal exporters (`_E<n>`, using
// CreateDataPropertyOrThrow so exports stay immune to frozen or setter-polluted
// Object.prototype) with zero eval/new Function.
import type { CheckedPolicyIR } from './check.js';
import { canEmitStaticRecord, isArrayIndexKey, isForbiddenKey, staticMapKey } from './emit-analyze.js';
import { walkIR, type IRExpr } from './ir.js';

const IDENT_KEY_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
// V8 flips empty objects added via dynamic keyed stores to slow dictionary mode
// at the 20th property (index 19). Smaller shapes stay fast via transitions.
const MIN_SHAPE_KEYS = 20;
const MAX_SHAPE_KEYS = 64;
const MAX_SHAPES = 64;

export interface RecordShape {
  readonly id: number;
  readonly keys: readonly string[];
}

export class ShapeRegistry {
  private readonly byKey = new Map<string, number>();
  private readonly list: RecordShape[] = [];

  /** Register a pre-validated static record key sequence; returns shape id or undefined. */
  register(keys: readonly string[]): number | undefined {
    if (keys.length < MIN_SHAPE_KEYS || keys.length > MAX_SHAPE_KEYS) return undefined;
    const sig = JSON.stringify(keys);
    const existing = this.byKey.get(sig);
    if (existing !== undefined) return existing;
    if (this.list.length >= MAX_SHAPES) return undefined;
    const seen = new Set<string>();
    for (const k of keys) {
      if (k.length > 4096 || isForbiddenKey(k) || isArrayIndexKey(k) || seen.has(k)) {
        return undefined;
      }
      seen.add(k);
    }
    const id = this.list.length;
    this.byKey.set(sig, id);
    this.list.push({ id, keys: [...keys] });
    return id;
  }

  /** Look up an already-registered static record key sequence without mutating the registry. */
  lookup(keys: readonly string[]): number | undefined {
    if (keys.length < MIN_SHAPE_KEYS || keys.length > MAX_SHAPE_KEYS) return undefined;
    return this.byKey.get(JSON.stringify(keys));
  }

  get size(): number {
    return this.list.length;
  }

  get shapes(): readonly RecordShape[] {
    return this.list;
  }
}

function propAccess(target: string, key: string): string {
  return key !== '__proto__' && IDENT_KEY_RE.test(key)
    ? `${target}.${key}`
    : `${target}[${JSON.stringify(key)}]`;
}

function propLiteralKey(key: string): string {
  return key !== '__proto__' && IDENT_KEY_RE.test(key) ? key : JSON.stringify(key);
}

/** Pre-register static record shapes across a checked module or transition IR. */
export function collectModuleShapes(checked: CheckedPolicyIR): ShapeRegistry {
  const registry = new ShapeRegistry();
  const scan = (expr: IRExpr) => {
    walkIR(expr, (node) => {
      if (node.type === 'mapLiteral' && canEmitStaticRecord(node.entries)) {
        registry.register(node.entries.map(({ key }) => staticMapKey(key)!));
      }
    });
  };
  for (const { fn, loop } of checked.functions.values()) {
    for (const l of fn.lets) scan(l.value);
    if (loop) {
      scan(loop.input);
      if (loop.step.kind === 'update') scan(loop.step.value);
      else for (const g of loop.step.guards) { scan(g.condition); scan(g.result); }
    }
    scan(fn.body);
  }
  const tr = checked.program.transition;
  if (tr) {
    if (tr.derivation) {
      for (const l of tr.derivation.lets) scan(l.value);
      scan(tr.derivation.expr);
    }
    for (const r of tr.requirements) {
      for (const l of r.lets) scan(l.value);
      scan(r.condition);
    }
  }
  return registry;
}

const SHAPE_PARAMS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

function shapeParam(index: number): string {
  return index < SHAPE_PARAMS.length ? SHAPE_PARAMS[index]! : `_${index - SHAPE_PARAMS.length}`;
}

/** Emit module-scope shape constructors, literal exporters, and compact registry init. */
export function emitShapeDecls(
  registry: ShapeRegistry,
  expRef: string,
  mkSpRef: string,
  regSpRef: string,
  shared: boolean,
): string[] {
  if (registry.size === 0) return [];
  const lines: string[] = [];
  const ctors: string[] = [];
  const directExp = expRef.length === 1 && !'svdn'.includes(expRef);
  const eVar = directExp ? expRef : 'e';
  const eInit = directExp ? '' : `e=${expRef},`;
  for (const shape of registry.shapes) {
    const { id, keys } = shape;
    const params = keys.map((_, i) => shapeParam(i)).join(',');
    const assigns = keys.map((k, i) => `${propAccess('this', k)}=${shapeParam(i)}`).join(';');
    const fields = keys
      .map((k) => `${propLiteralKey(k)}:${eVar}(s,${propAccess('v', k)},n)`)
      .join(',');
    lines.push(
      `function _S${id}(${params}){${assigns}}`,
      `function _E${id}(s,v,d){const ${eInit}n=d+1;return{${fields}}}`,
      `_S${id}.prototype=${mkSpRef}(_E${id});`,
    );
    ctors.push(`_S${id}`);
  }
  // Ordered keys are derived once at load via Object.keys(new _S<n>()) to avoid
  // duplicating JSON key string tables in emitted modules.
  const tableExpr = `${regSpRef}([${ctors.join(',')}])`;
  lines.push(shared ? `const _sp=${tableExpr};` : `_modSp=${tableExpr};`);
  return lines;
}
