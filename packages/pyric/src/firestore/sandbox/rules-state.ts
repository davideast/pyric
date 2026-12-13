/**
 * RulesState — the deployed rules source and its parsed AST (ADR-0009,
 * PR B3, decision 5).
 *
 * One holder for what used to be spread across the engine facade as
 * `rulesSource`, `parsedRulesCache`, and the `rulesAst()` accessor.
 * Shared by the rules-gated read paths (RulesReadEngine's query-proof
 * gate) and the write engine's simulate path.
 *
 * RULES-B11 — the AST cache exists because the query-proof gate needs
 * the matched `list` rule's condition AST on EVERY list read;
 * re-parsing the (unchanging) rules source per read would be O(source)
 * on the listener hot path. Writes, document reads and list residuals
 * evaluate the same cached AST, and the source map beside it, through
 * `simulateParsed`, so no request parses. The cache is keyed on the exact source
 * string so `deployRules` / `seed` invalidate it for free by calling
 * {@link set}.
 */
import {
  checkRulesSource,
  parseToAST,
  readAuthoredSourceMap,
  type AuthoredSourceMap,
  type FirestoreRules,
} from '@pyric/rules/internal/firestore-runtime';
import { resolveFirestoreModulesIfRegistered } from './rules-linter-registry.js';

import type { TestResult } from '@pyric/rules/internal/firestore-runtime';
import { captureRulesEvidence, captureQueryEvidence } from './rules-evidence.js';
import type { RulesEvidence } from '../../sandbox/types/rules-evidence.js';
import { readIndexConfig } from '../../indexes/query-analysis.js';
import type { IndexesConfig } from '../../indexes/types.js';

// Diagnostic identity only; rules evaluation also works outside secure contexts.
function rulesVersion(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `rules-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

const MODULAR_RULES_VERSION_RE = /rules_version\s*=\s*['"]2\+modules['"]/;

function lowerModularFirestoreRules(source: string): string {
  if (!MODULAR_RULES_VERSION_RE.test(source)) return source;
  const ast = parseToAST(source);
  if (!ast || ast.version !== '2+modules') return source;
  return resolveFirestoreModulesIfRegistered(source, 'cloud.firestore');
}

export class RulesState {
  private version = rulesVersion();

  captureEvidence(result: TestResult, scope: RulesEvidence['scope'] = 'request'): RulesEvidence {
    return captureRulesEvidence(result, this.version, scope);
  }

  captureQueryEvidence(proof: import('../../sandbox/types/query-proof.js').QueryProofDiagnostic, residual?: RulesEvidence): RulesEvidence {
    return captureQueryEvidence(proof, this.version, residual);
  }

  private currentSource: string;
  private explicitRules: boolean;
  private currentIndexes: IndexesConfig | null = null;

  /** Installed `firestore.indexes.json` config, or null when missing-index checks only warn. */
  get indexes(): IndexesConfig | null {
    return this.currentIndexes;
  }

  setIndexes(config: IndexesConfig | null): void {
    this.currentIndexes = config === null ? null : structuredClone(readIndexConfig(config));
  }

  /**
   * RULES-B11 — parsed-AST cache, keyed on the exact source string.
   * `ast` is `null` when production's load check refuses the source: it
   * doesn't parse, its service is not `cloud.firestore`, or it breaks one
   * of production's compile limits (the simulate() call then reports the
   * failure on its own).
   */
  private parsedCache: { source: string; ast: FirestoreRules | null } | null = null;

  /** The source map read from the source, cached on the same key. */
  private sourceMapCache: { source: string; sourceMap: AuthoredSourceMap } | null = null;

  constructor(initialSource: string, explicit = false) {
    this.currentSource = lowerModularFirestoreRules(initialSource);
    this.explicitRules = explicit && this.currentSource !== '';
  }

  /** The currently deployed rules source. */
  get source(): string {
    return this.currentSource;
  }

  /** Whether the current rules source was explicitly installed rather than the built-in default. */
  get isExplicit(): boolean {
    return this.explicitRules;
  }

  /**
   * Install a new rules source (seed / deployRules). Cache invalidation
   * is implicit: {@link ast} re-parses when the cached source string no
   * longer matches — installing the byte-identical source keeps the
   * cached AST warm.
   */
  set(source: string, explicit = source !== ''): void {
    const lowered = lowerModularFirestoreRules(source);
    if (this.currentSource !== lowered) this.version = rulesVersion();
    this.currentSource = lowered;
    this.explicitRules = explicit && lowered !== '';
  }

  /**
   * The parsed rules AST for the current source, cached per source
   * string. Returns `null` when production would not load the source as
   * Firestore rules, so no request evaluates it and the sandbox fails
   * closed.
   */
  ast(): FirestoreRules | null {
    if (this.parsedCache?.source !== this.currentSource) {
      const checked = checkRulesSource(this.currentSource);
      this.parsedCache = { source: this.currentSource, ast: checked.ok ? checked.ast : null };
    }
    return this.parsedCache.ast;
  }

  /**
   * The authored-location source map embedded in the current source,
   * read once per source string. Empty when the source carries none.
   */
  sourceMap(): AuthoredSourceMap {
    if (this.sourceMapCache?.source !== this.currentSource) {
      this.sourceMapCache = {
        source: this.currentSource,
        sourceMap: readAuthoredSourceMap(this.currentSource),
      };
    }
    return this.sourceMapCache.sourceMap;
  }
}
