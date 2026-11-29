import {
  cloneCompiledRtdbNode,
  getCachedCompiledRtdb,
  setCachedCompiledRtdb,
  snapshotAndKeyRtdbDoc,
} from './compile-cache.js';
import { CHAINED_TERMS_MESSAGE } from './expression-engine.js';
import { parseExpression } from './grammar/RtdbExprParser.js';
import { lintFastRtdbExpr, validateFastRtdbExpr } from './grammar/fast-checks.js';
import {
  collectFastIdentifiers,
  tryFastParseRtdbExpression,
  type FastParseSuccess,
} from './grammar/fast-parser.js';
import { lintExpression } from './grammar/linter.js';
import { attachRtdbRuleAst } from './grammar/simulator.js';
import { validateExpression } from './grammar/validator.js';
import { SimulateHandler } from './simulation/handler.js';
import type { SimulationInput, SimulateResult, SimulateRtdbOptions } from './simulation/spec.js';
import { SYSTEM_KEYS, structuralFindings } from './structure.js';
import type { RtdbNode, RtdbRuleExpression } from './types.js';

export type { SimulateRtdbOptions };

/** The environment-independent tree produced from an RTDB rules document. */
export type CompiledRtdbRules = RtdbNode;

function buildRuleExpressionWithCache(
  raw: string,
  context: 'read' | 'write' | 'validate',
  pathVariables: string[],
  parseMemo: Map<string, FastParseSuccess | null> | undefined,
): RtdbRuleExpression {
  try {
    let fast: FastParseSuccess | null;
    if (parseMemo !== undefined) {
      const existing = parseMemo.get(raw);
      if (existing !== undefined) {
        fast = existing;
      } else {
        fast = tryFastParseRtdbExpression(raw);
        parseMemo.set(raw, fast);
      }
    } else {
      fast = tryFastParseRtdbExpression(raw);
    }
    if (fast !== null) {
      const referencedIdentifiers = collectFastIdentifiers(fast.ast);
      const errors = validateFastRtdbExpr(fast.ast, context, pathVariables);
      const warnings = lintFastRtdbExpr(fast.ast, context, fast.source);
      const rule: RtdbRuleExpression = {
        raw,
        parsed: {
          raw,
          valid: errors.length === 0,
          errors,
          warnings,
          referencedIdentifiers,
        },
      };
      attachRtdbRuleAst(rule, fast.ast);
      return rule;
    }
    const parsed = parseExpression(raw);
    const errors = parsed.valid ? validateExpression(raw, context, pathVariables) : parsed.errors;
    const warnings = parsed.valid ? lintExpression(raw, context) : [];
    return {
      raw,
      parsed: {
        ...parsed,
        valid: parsed.valid && errors.length === 0,
        errors,
        warnings,
      },
    };
  } catch (e) {
    // The parse, validation, and lint passes recurse once per term; a chain
    // of thousands of terms can exhaust the host stack in them after the
    // match itself succeeds.
    if (!(e instanceof RangeError)) throw e;
    return {
      raw,
      parsed: {
        raw,
        valid: false,
        errors: [{ code: 'PARSE_ERROR', message: CHAINED_TERMS_MESSAGE }],
        warnings: [],
        referencedIdentifiers: [],
      },
    };
  }
}

export function buildRuleExpression(
  raw: string,
  context: 'read' | 'write' | 'validate',
  pathVariables: string[] = [],
): RtdbRuleExpression {
  return buildRuleExpressionWithCache(raw, context, pathVariables, undefined);
}

function compileNode(
  rulesObj: Record<string, unknown>,
  path: string,
  pathVariables: string[],
  parseMemo: Map<string, FastParseSuccess | null>,
): RtdbNode {
  const node: RtdbNode = {
    path,
    pathVariables: [...pathVariables],
    children: [],
  };

  for (const [key, context] of [
    ['.read', 'read'],
    ['.write', 'write'],
    ['.validate', 'validate'],
  ] as const) {
    const value = rulesObj[key];
    if (value !== undefined) {
      if (typeof value === 'boolean' || typeof value === 'string' || value === null) {
        node[context] = buildRuleExpressionWithCache(String(value), context, pathVariables, parseMemo);
      } else {
        const raw = JSON.stringify(value) ?? String(value);
        node[context] = {
          raw,
          parsed: {
            raw,
            valid: false,
            errors: [],
            warnings: [],
            referencedIdentifiers: [],
          },
        };
      }
    }
  }

  const indexOn = rulesObj['.indexOn'];
  if (indexOn !== undefined) {
    node.indexOn = Array.isArray(indexOn) ? indexOn.map(String) : [String(indexOn)];
  }

  const structure = structuralFindings(path, rulesObj);
  if (structure.length > 0) node.structure = structure;

  for (const [key, child] of Object.entries(rulesObj)) {
    // A dotted key that is not a rule key names no location, so it is never a child.
    if (key.startsWith('.') || SYSTEM_KEYS.has(key)) continue;
    if (typeof child !== 'object' || child === null || Array.isArray(child)) continue;
    const childPath = path === '/' ? `/${key}` : `${path}/${key}`;
    const childPathVariables = key.startsWith('$')
      ? [...pathVariables, key]
      : [...pathVariables];
    node.children.push(
      compileNode(child as Record<string, unknown>, childPath, childPathVariables, parseMemo),
    );
  }

  return node;
}

function validateRulesDocument(rulesJson: unknown): { document: Record<string, unknown>; rules: Record<string, unknown> } {
  if (!rulesJson || typeof rulesJson !== 'object') {
    throw new Error('Invalid rules JSON: expected an object');
  }
  const document = rulesJson as Record<string, unknown>;
  if (!('rules' in document)) {
    throw new Error('Invalid rules JSON: missing top-level "rules" key');
  }
  const rules = document.rules;
  if (typeof rules !== 'object' || rules === null || Array.isArray(rules)) {
    throw new Error('Invalid rules JSON: "rules" must be an object');
  }
  return { document, rules: rules as Record<string, unknown> };
}

function compileCachedSnapshot(snapshot: Record<string, unknown>, cacheKey: string): CompiledRtdbRules {
  const { rules } = validateRulesDocument(snapshot);
  const cached = getCachedCompiledRtdb(cacheKey);
  if (cached !== undefined) return cached;
  // Memoize parses strictly within this single compile call (never across calls).
  const parseMemo = new Map<string, FastParseSuccess | null>();
  const compiled = compileNode(rules, '/', [], parseMemo);
  setCachedCompiledRtdb(cacheKey, compiled);
  return compiled;
}

/**
 * Compile an internal, already-detached plain snapshot paired with its
 * single-pass `snapshotAndKeyRtdbDoc` key. Callers must guarantee `snapshot`
 * is never mutated or exposed directly.
 */
export function compileRtdbRulesSharedSnapshot(
  snapshot: Record<string, unknown>,
  cacheKey: string,
): CompiledRtdbRules {
  return compileCachedSnapshot(snapshot, cacheKey);
}

/**
 * Compile `rulesJson`, reusing a private bounded LRU entry for identical
 * plain JSON documents. Captures a detached plain snapshot alongside the key
 * so Proxy TOCTOU mismatches cannot poison the cache. Internal callers that
 * never mutate or expose the returned `RtdbNode` may call this directly to
 * skip defensive tree cloning.
 */
export function compileRtdbRulesShared(rulesJson: unknown): CompiledRtdbRules {
  if (!rulesJson || typeof rulesJson !== 'object') {
    throw new Error('Invalid rules JSON: expected an object');
  }
  const snapped = snapshotAndKeyRtdbDoc(rulesJson as Record<string, unknown>);
  if (snapped !== null) {
    return compileCachedSnapshot(snapped.snapshot, snapped.key);
  }
  const { rules } = validateRulesDocument(rulesJson);
  const parseMemo = new Map<string, FastParseSuccess | null>();
  return compileNode(rules, '/', [], parseMemo);
}

export function compileRtdbRules(rulesJson: unknown): CompiledRtdbRules {
  if (!rulesJson || typeof rulesJson !== 'object') {
    throw new Error('Invalid rules JSON: expected an object');
  }
  const snapped = snapshotAndKeyRtdbDoc(rulesJson as Record<string, unknown>);
  if (snapped !== null) {
    return cloneCompiledRtdbNode(compileCachedSnapshot(snapped.snapshot, snapped.key));
  }
  const { rules } = validateRulesDocument(rulesJson);
  const parseMemo = new Map<string, FastParseSuccess | null>();
  return compileNode(rules, '/', [], parseMemo);
}

function rawToRuleValue(raw: string): string | boolean {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return raw;
}

function serializeNode(node: RtdbNode): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (node.read) result['.read'] = rawToRuleValue(node.read.raw);
  if (node.write) result['.write'] = rawToRuleValue(node.write.raw);
  if (node.validate) result['.validate'] = rawToRuleValue(node.validate.raw);
  if (node.indexOn) result['.indexOn'] = [...node.indexOn];

  for (const child of node.children) {
    const segments = child.path.split('/').filter(Boolean);
    const segment = segments[segments.length - 1];
    if (segment === undefined) continue;
    Object.defineProperty(result, segment, {
      value: serializeNode(child),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return result;
}

export function serializeRtdbRules(
  compiled: CompiledRtdbRules,
): { rules: Record<string, unknown> } {
  if (!compiled || typeof compiled !== 'object' || !('path' in compiled)) {
    throw new Error("Invalid compiled rules: expected a rules node with a 'path' property");
  }
  return { rules: serializeNode(compiled) };
}

export function simulateRtdbRules(
  compiled: CompiledRtdbRules,
  input: SimulationInput,
  options?: SimulateRtdbOptions,
): SimulateResult {
  return new SimulateHandler().execute(compiled, input, options);
}
