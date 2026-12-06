import {
  CHAINED_TERMS_MESSAGE,
  cacheRuleAst,
  matchRtdbExpression,
  type RtdbExpressionMatch,
  type RtdbParsedAst,
} from './expression-engine.js';
import {
  extractReferencedIdentifiers,
  parseExpressionFromMatch,
} from './grammar/RtdbExprParser.js';
import { lintAst } from './grammar/linter.js';
import { validateAst } from './grammar/validator.js';
import { SimulateHandler } from './simulation/handler.js';
import type { SimulationInput, SimulateResult, SimulateRtdbOptions } from './simulation/spec-runtime.js';
import { SYSTEM_KEYS, structuralFindings } from './structure.js';
import type { RtdbNode, RtdbRuleExpression } from './types.js';

export type { SimulateRtdbOptions };

/** The environment-independent tree produced from an RTDB rules document. */
export type CompiledRtdbRules = RtdbNode;

export interface BuildRuleExpressionOptions {
  /** Whether to run expression-level lint checks during compilation. Defaults to `true`. */
  lint?: boolean;
}

export type CompileRtdbRulesOptions = BuildRuleExpressionOptions;

/** Per-compilation cache so identical rule expressions in one ruleset parse strictly once. */
export interface RtdbCompileParseCache {
  readonly matches: Map<string, RtdbExpressionMatch>;
  readonly identifiers: WeakMap<RtdbParsedAst, readonly string[]>;
}

export function createRtdbCompileParseCache(): RtdbCompileParseCache {
  return {
    matches: new Map(),
    identifiers: new WeakMap(),
  };
}

export function buildRuleExpressionWithCache(
  raw: string,
  context: 'read' | 'write' | 'validate',
  pathVariables: string[] = [],
  options?: BuildRuleExpressionOptions,
  cache?: RtdbCompileParseCache,
): RtdbRuleExpression {
  try {
    let matched = cache?.matches.get(raw);
    if (matched === undefined) {
      matched = matchRtdbExpression(raw);
      cache?.matches.set(raw, matched);
    }

    let cachedIds: readonly string[] | undefined;
    if (matched.ok && !matched.ast.hasUnescapedRawNewline && cache !== undefined) {
      cachedIds = cache.identifiers.get(matched.ast);
      if (cachedIds === undefined) {
        cachedIds = extractReferencedIdentifiers(matched.ast.root);
        cache.identifiers.set(matched.ast, cachedIds);
      }
    }

    const parsed = parseExpressionFromMatch(raw, matched, cachedIds);
    const errors = parsed.valid && matched.ok
      ? validateAst(matched.ast, context, pathVariables)
      : parsed.errors;
    const warnings = parsed.valid && matched.ok && options?.lint !== false
      ? lintAst(matched.ast, context)
      : [];
    const ruleExpr: RtdbRuleExpression = {
      raw,
      parsed: {
        ...parsed,
        valid: parsed.valid && errors.length === 0,
        errors,
        warnings,
      },
    };
    if (matched.ok) {
      cacheRuleAst(ruleExpr, matched.ast);
    }
    return ruleExpr;
  } catch (e) {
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
  options?: BuildRuleExpressionOptions,
): RtdbRuleExpression {
  return buildRuleExpressionWithCache(raw, context, pathVariables, options);
}

function compileNode(
  rulesObj: Record<string, unknown>,
  path: string,
  pathVariables: string[],
  options: CompileRtdbRulesOptions | undefined,
  cache: RtdbCompileParseCache,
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
        node[context] = buildRuleExpressionWithCache(String(value), context, pathVariables, options, cache);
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
      compileNode(child as Record<string, unknown>, childPath, childPathVariables, options, cache),
    );
  }

  return node;
}

export function compileRtdbRules(
  rulesJson: unknown,
  options?: CompileRtdbRulesOptions,
): CompiledRtdbRules {
  if (!rulesJson || typeof rulesJson !== 'object') {
    throw new Error('Invalid rules JSON: expected an object');
  }
  const document = rulesJson as Record<string, unknown>;
  if (!('rules' in document)) {
    throw new Error('Invalid rules JSON: missing top-level "rules" key');
  }
  if (typeof document.rules !== 'object' || document.rules === null || Array.isArray(document.rules)) {
    throw new Error('Invalid rules JSON: "rules" must be an object');
  }
  return compileNode(document.rules as Record<string, unknown>, '/', [], options, createRtdbCompileParseCache());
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
