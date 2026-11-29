// Strictly validated declarative binding types and closed-schema helpers for RTDB lowering.
// Pure isomorphic TypeScript; pure 7-bit ASCII allowlists with zero raw expression interpolation.

export type RtdbLeafType = 'number' | 'string' | 'boolean' | 'any';
export type RtdbRuleContext = 'read' | 'write' | 'validate';
export type RtdbRuleOperation = '.read' | '.write' | '.validate';

export type RtdbPathSegment =
  | string
  | { readonly wildcard: string }
  | { readonly auth: 'uid' };

export interface RtdbSnapshotBinding {
  snapshot: 'data' | 'newData' | 'root';
  /** Walk up parent snapshot(s): `true` = 1 level, positive int <= 16 = N levels. Forbidden on `root`. */
  parent?: boolean | number;
  /** Static `/`-separated child path segments validated against strict key allowlist. */
  path?: string;
  /** Ordered static/dynamic child segments (e.g. `['rooms', { wildcard: '$session' }]`). */
  segments?: readonly RtdbPathSegment[];
  type?: RtdbLeafType;
  /**
   * Declare that an exact dotted policy binding (e.g. `input.room`) is always present
   * on the host scope as `null` when absent in RTDB, rather than throwing a missing-key error.
   * Defaults to `false` for dotted paths so child missing-vs-null soundness stays strict.
   */
  nullable?: boolean;
}

export interface RtdbAuthBinding {
  readonly kind: 'auth';
}

export interface RtdbAuthUidBinding {
  readonly kind: 'auth.uid';
}

/**
 * Flat `auth.token.<claim>` binding (single or dotted path up to 8 segments).
 * Note: for nested flat claims (`auth.token.a.b`), RTDB reads with missing or non-map
 * intermediate segments evaluate as `null` (unlike stepping `.token.a.b` off an `auth`
 * object binding, which enforces `(auth != null)` and `(auth.token.a.b != null)`).
 */
export interface RtdbAuthTokenBinding {
  readonly kind: 'auth.token';
  readonly claim: string;
  readonly type?: RtdbLeafType;
}

export interface RtdbNowBinding {
  readonly kind: 'now';
}

export interface RtdbWildcardBinding {
  readonly kind: 'wildcard';
  readonly name: string;
}

export type RtdbBinding =
  | 'data'
  | 'newData'
  | 'root'
  | 'now'
  | 'auth'
  | 'auth.uid'
  | `auth.token.${string}`
  | `$${string}`
  | RtdbSnapshotBinding
  | RtdbAuthBinding
  | RtdbAuthUidBinding
  | RtdbAuthTokenBinding
  | RtdbNowBinding
  | RtdbWildcardBinding;

export type RtdbBindings = Readonly<Record<string, RtdbBinding>>;

/** Companion closed-schema requirement emitted for `keys().hasOnly([...])` on `newData`. */
export interface RtdbClosedSchema {
  /** Static child segments under `newData` (`[]` for the rule's own node). */
  readonly path: readonly string[];
  /** Deduplicated allowlist of legal child keys at `path`. */
  readonly allowedKeys: readonly string[];
}

/** Placement guidance metadata for an emitted RTDB predicate. */
export interface RtdbPlacementDescriptor {
  readonly allowedOperations: readonly RtdbRuleOperation[];
  /** True when the predicate can reject deletes (`newData == null`), requiring `.write` placement. */
  readonly enforcesDeletes: boolean;
}

export type NormalizedRtdbBinding =
  | {
    readonly kind: 'snapshot';
    readonly snapshot: 'data' | 'newData' | 'root';
    readonly parentDepth: number;
    readonly segments: readonly RtdbPathSegment[];
    readonly type?: RtdbLeafType;
    readonly nullable?: boolean;
  }
  | RtdbAuthBinding
  | RtdbAuthUidBinding
  | { readonly kind: 'auth.token'; readonly claim: string; readonly segments: readonly string[]; readonly type?: RtdbLeafType }
  | RtdbNowBinding
  | { readonly kind: 'wildcard'; readonly name: string };

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const CHILD_KEY_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;
const WILDCARD_NAME = /^\$[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const CLAIM_SEGMENT = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const LEAF_TYPES = new Set<string>(['number', 'string', 'boolean', 'any']);
const MAX_PATH_DEPTH = 32;
const MAX_PARENT_DEPTH = 16;
const MAX_CLAIM_DEPTH = 8;

/** Strict allowlist for a single RTDB child key (supports numeric `'0'..'9'+` and hyphens, rejects `.#$[]/`). */
export function isSafeRtdbChildKey(segment: string): boolean {
  return typeof segment === 'string' && CHILD_KEY_SEGMENT.test(segment) && !FORBIDDEN_KEYS.has(segment);
}

/** Strict allowlist for a `$wildcard` path variable identifier. */
export function isSafeRtdbWildcard(name: string): boolean {
  return typeof name === 'string' && WILDCARD_NAME.test(name) && !FORBIDDEN_KEYS.has(name.slice(1));
}

/** Strict allowlist for dotted `auth.token.<claim>` paths (1..8 identifier segments). */
export function parseSafeRtdbClaimPath(claim: string): readonly string[] | undefined {
  if (typeof claim !== 'string' || !claim.length) return undefined;
  const parts = claim.split('.');
  if (parts.length > MAX_CLAIM_DEPTH) return undefined;
  for (const part of parts) {
    if (!CLAIM_SEGMENT.test(part) || FORBIDDEN_KEYS.has(part)) return undefined;
  }
  return parts;
}

const SIMPLE_GUARD_TARGET = /^(?:\$[A-Za-z_][A-Za-z0-9_]*|auth\.uid|(?:data|newData|root)(?:\.parent\(\))*(?:\.child\((?:"[A-Za-z0-9_/-]+"|\$[A-Za-z_][A-Za-z0-9_]*|auth\.uid)\))*\.val\(\))$/;

/** Runtime guard blocking empty, multi-segment (`/`), priority (`.`), and forbidden RTDB key chars on dynamic `.child(expr)`. */
export function safeDynamicChildKeyGuard(exprText: string): string {
  const target = SIMPLE_GUARD_TARGET.test(exprText) ? exprText : `(${exprText})`;
  return `(${target}.length > 0 && !${target}.contains("/") && !${target}.contains(".")`
    + ` && !${target}.contains("#") && !${target}.contains("$")`
    + ` && !${target}.contains("[") && !${target}.contains("]"))`;
}

function normalizePathSegment(seg: unknown): RtdbPathSegment | undefined {
  if (typeof seg === 'string') return isSafeRtdbChildKey(seg) ? seg : undefined;
  if (!seg || typeof seg !== 'object') return undefined;
  const rec = seg as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (keys.length === 1 && keys[0] === 'wildcard' && typeof rec.wildcard === 'string') {
    return isSafeRtdbWildcard(rec.wildcard) ? { wildcard: rec.wildcard } : undefined;
  }
  if (keys.length === 1 && keys[0] === 'auth' && rec.auth === 'uid') {
    return { auth: 'uid' };
  }
  return undefined;
}

function normalizeParentDepth(raw: unknown, snapshot: 'data' | 'newData' | 'root'): number | undefined {
  if (raw === undefined || raw === false || raw === 0) return 0;
  if (snapshot === 'root') return undefined;
  if (raw === true) return 1;
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= MAX_PARENT_DEPTH) {
    return raw;
  }
  return undefined;
}

export function normalizeRtdbBinding(binding: RtdbBinding): NormalizedRtdbBinding | undefined {
  if (typeof binding === 'string') {
    if (binding === 'data' || binding === 'newData' || binding === 'root') {
      return { kind: 'snapshot', snapshot: binding, parentDepth: 0, segments: [] };
    }
    if (binding === 'now') return { kind: 'now' };
    if (binding === 'auth') return { kind: 'auth' };
    if (binding === 'auth.uid') return { kind: 'auth.uid' };
    if (binding.startsWith('auth.token.')) {
      const claim = binding.slice('auth.token.'.length);
      const segments = parseSafeRtdbClaimPath(claim);
      return segments ? { kind: 'auth.token', claim, segments } : undefined;
    }
    if (binding.startsWith('$') && isSafeRtdbWildcard(binding)) {
      return { kind: 'wildcard', name: binding };
    }
    return undefined;
  }
  if (!binding || typeof binding !== 'object') return undefined;
  const rec = binding as unknown as Record<string, unknown>;
  if ('kind' in rec && rec.kind !== undefined) {
    if (rec.kind === 'auth') return { kind: 'auth' };
    if (rec.kind === 'auth.uid') return { kind: 'auth.uid' };
    if (rec.kind === 'now') return { kind: 'now' };
    if (rec.kind === 'wildcard') {
      return typeof rec.name === 'string' && isSafeRtdbWildcard(rec.name)
        ? { kind: 'wildcard', name: rec.name }
        : undefined;
    }
    if (rec.kind === 'auth.token') {
      if (typeof rec.claim !== 'string') return undefined;
      if (rec.type !== undefined && (typeof rec.type !== 'string' || !LEAF_TYPES.has(rec.type))) return undefined;
      const segments = parseSafeRtdbClaimPath(rec.claim);
      return segments
        ? { kind: 'auth.token', claim: rec.claim, segments, type: rec.type as RtdbLeafType | undefined }
        : undefined;
    }
    return undefined;
  }
  if (rec.snapshot !== 'data' && rec.snapshot !== 'newData' && rec.snapshot !== 'root') return undefined;
  const parentDepth = normalizeParentDepth(rec.parent, rec.snapshot);
  if (parentDepth === undefined) return undefined;
  if (rec.nullable !== undefined && typeof rec.nullable !== 'boolean') return undefined;
  if (rec.type !== undefined && (typeof rec.type !== 'string' || !LEAF_TYPES.has(rec.type))) return undefined;
  const segments: RtdbPathSegment[] = [];
  if (rec.path !== undefined) {
    if (typeof rec.path !== 'string' || !rec.path.length) return undefined;
    for (const part of rec.path.split('/')) {
      if (!isSafeRtdbChildKey(part)) return undefined;
      segments.push(part);
    }
  }
  if (rec.segments !== undefined) {
    if (!Array.isArray(rec.segments)) return undefined;
    for (const rawSeg of rec.segments) {
      const parsed = normalizePathSegment(rawSeg);
      if (!parsed) return undefined;
      segments.push(parsed);
    }
  }
  if (segments.length > MAX_PATH_DEPTH) return undefined;
  return {
    kind: 'snapshot',
    snapshot: rec.snapshot,
    parentDepth,
    segments,
    type: rec.type as RtdbLeafType | undefined,
    nullable: rec.nullable as boolean | undefined,
  };
}

/** Whether a binding references `newData` (forbidden in `.read` rules). */
export function bindingUsesNewData(binding: RtdbBinding): boolean {
  const parsed = normalizeRtdbBinding(binding);
  return parsed?.kind === 'snapshot' && parsed.snapshot === 'newData';
}

/** Build a compact RTDB snapshot expression, joining consecutive validated static segments into one `.child("a/b")`. */
export function buildSnapshotNodeExpr(
  snapshot: 'data' | 'newData' | 'root',
  parentDepth: number,
  segments: readonly RtdbPathSegment[],
  pathVars: Set<string>,
): { nodeExpr: string; guards: string[]; activeConds: string[]; staticNewDataPath?: string[] } {
  let expr = snapshot + '.parent()'.repeat(parentDepth);
  const guards: string[] = [];
  const activeConds: string[] = [];
  let staticRun: string[] = [];
  let allStatic = snapshot === 'newData' && parentDepth === 0;
  const staticPath: string[] = [];
  const flushStatic = () => {
    if (staticRun.length) {
      expr += '.child(' + JSON.stringify(staticRun.join('/')) + ')';
      staticRun = [];
    }
  };
  for (const seg of segments) {
    if (typeof seg === 'string') {
      staticRun.push(seg);
      if (allStatic) staticPath.push(seg);
    } else if ('wildcard' in seg) {
      allStatic = false;
      flushStatic();
      pathVars.add(seg.wildcard);
      // Place in `guards` (not `activeCond`) so invalid/traversal keys fail closed under both polarities.
      guards.push(safeDynamicChildKeyGuard(seg.wildcard));
      expr += '.child(' + seg.wildcard + ')';
    } else {
      allStatic = false;
      flushStatic();
      guards.push('(auth != null && auth.uid != null)', safeDynamicChildKeyGuard('auth.uid'));
      expr += '.child(auth.uid)';
    }
  }
  flushStatic();
  return {
    nodeExpr: expr,
    guards,
    activeConds,
    staticNewDataPath: allStatic ? staticPath : undefined,
  };
}

/** Append one validated static child segment to a snapshot expression, coalescing adjacent static `.child("...")`. */
export function appendStaticChild(nodeExpr: string, segment: string): string {
  const suffixMatch = /\.child\("([A-Za-z0-9_/-]+)"\)$/.exec(nodeExpr);
  if (suffixMatch) {
    return nodeExpr.slice(0, suffixMatch.index) + '.child(' + JSON.stringify(suffixMatch[1] + '/' + segment) + ')';
  }
  return nodeExpr + '.child(' + JSON.stringify(segment) + ')';
}

/** Construct companion RTDB child rule entries enforcing closed keys via `$other: { '.validate': false }`. */
export function buildClosedSchemaRules(allowedKeys: readonly string[]): Record<string, { '.validate': boolean }> {
  const out: Record<string, { '.validate': boolean }> = {};
  for (const key of allowedKeys) {
    if (!isSafeRtdbChildKey(key)) throw new Error('Unsafe RTDB closed-schema key: ' + key);
    out[key] = { '.validate': true };
  }
  out.$other = { '.validate': false };
  return out;
}

/** Verify that a rules JSON object enforces a companion `$other: false` closed schema with no extra literal keys. */
export function verifyRtdbClosedSchema(
  rootRules: unknown,
  baseParts: readonly string[],
  schema: RtdbClosedSchema,
): string | undefined {
  const fullParts = [...baseParts, ...schema.path];
  let node: unknown = rootRules;
  for (const part of fullParts) {
    node = node && typeof node === 'object' && !Array.isArray(node) && Object.hasOwn(node, part)
      ? (node as Record<string, unknown>)[part]
      : undefined;
  }
  const location = '/' + fullParts.join('/');
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    return 'Missing closed-schema node at ' + location;
  }
  const rec = node as Record<string, unknown>;
  const allowed = new Set(schema.allowedKeys);
  let wildcardCount = 0;
  let hasClosedWildcard = false;
  for (const [key, child] of Object.entries(rec)) {
    if (key.startsWith('.')) continue;
    if (key.startsWith('$')) {
      wildcardCount++;
      const val = child && typeof child === 'object' && !Array.isArray(child) && Object.hasOwn(child, '.validate')
        ? (child as Record<string, unknown>)['.validate']
        : undefined;
      if (val !== false && val !== 'false') {
        return 'Wildcard child "' + key + '" must enforce ".validate": false at ' + location;
      }
      hasClosedWildcard = true;
      continue;
    }
    if (!allowed.has(key)) {
      return 'Unlisted literal child "' + key + '" bypasses closed schema at ' + location;
    }
  }
  if (wildcardCount > 1) {
    return 'Duplicate wildcard children in closed schema at ' + location;
  }
  if (!hasClosedWildcard) {
    return 'Missing closed-schema $other: { ".validate": false } at ' + location;
  }
  for (const key of schema.allowedKeys) {
    if (!Object.hasOwn(rec, key)) {
      return 'Missing allowed literal child "' + key + '" for closed schema at ' + location;
    }
  }
  return undefined;
}
