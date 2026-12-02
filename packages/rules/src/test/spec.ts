import { z } from 'zod';
import { resolveServerTimestamps, reviveFirestoreNumbers } from '../simulator/firestore-values.js';
import { projectAfterState } from '../simulator/project-after-state.js';
import { RulesValue } from '../simulator/wrappers/base.js';
import { Timestamp } from '../simulator/wrappers/timestamp.js';
import { normalizeAuthState } from '../auth/auth-state.js';
import {
  createResourceRefusal,
  isIsoInstant,
  ISO_INSTANT_FORM,
  isUnescapedServerTimestampSentinel,
  requestTimeRefusal,
} from './case-refusals.js';
import { encodeWireDocument } from './wire-values.js';

// ---- Canonical shared primitives ----

/**
 * THE Firestore rules method union — the one canonical declaration.
 * Everything that talks about per-method access (the simulator's
 * `TestCase`, the playground's workspace-test runner, the app-spec
 * access matrix) imports this; nothing redeclares it.
 *
 * Note: this is the RULES vocabulary (`request.method`). Data-plane
 * vocabularies that include `set` (sandbox `RequestEvent`, traffic
 * types) are deliberately distinct — `set` lowers to create/update at
 * rules-evaluation time.
 */
export {
  FIRESTORE_METHODS,
  normalizeDocPath,
  projectEvaluatedRule,
  renderLegacyDebugMessages,
} from './spec-runtime.js';
export type {
  EvaluatedRuleInfo,
  ExpressionReportLevel,
  FirestoreMethod,
  FunctionMock,
  ListQuery,
  ListQueryOrderDirection,
  ListQueryWhereConstraint,
  PathResolutionEntry,
  PathResolutionTrace,
  RuleEvaluation,
  RulesResourceLimit,
  RulesTestApiResultDetails,
  RulesTestIssue,
  SerializedListQueryWrapper,
  TestCase,
  TestFirestoreRulesResult,
  TestIdentity,
  TestResult,
  WriteMode,
} from './spec-runtime.js';
import {
  FIRESTORE_METHODS,
  normalizeDocPath,
  type ExpressionReportLevel,
  type FunctionMock,
  type ListQuery,
  type SerializedListQueryWrapper,
  type TestCase,
  type TestIdentity,
} from './spec-runtime.js';

/**
 * THE test-identity shape — a signed-in principal for a rules check.
 * Custom claims live under `token` and read as
 * `request.auth.token.<name>` in rules. `null` at usage sites means
 * unauthenticated; the shape itself is always a signed-in identity.
 */
export const TestIdentitySchema = z.object({
  uid: z.string(),
  tenant: z.string().optional(),
  token: z.record(z.string(), z.unknown()).optional(),
});

// ---- Simplified agent-friendly types ----

export const FunctionMockSchema = z.object({
  function: z.enum(['get', 'exists']).describe('Firestore function to mock'),
  path: z.string().describe('Document path, e.g. "users/alice"'),
  result: z.union([z.record(z.string(), z.unknown()), z.boolean()]).describe('Document data for get, boolean for exists'),
});

/**
 * Item 0.D / Item 7 — typed write-mode discriminator.
 *
 * Without this, an `update` test had to pre-merge its payload into the
 * post-state by hand (because the simulator just used `tc.data` as the
 * after-state). That works for shallow updates, but for nested-map
 * updates and dot-path updates it silently produces the wrong shape —
 * which then makes `request.resource.data.x.y` and `getAfter()` lie.
 *
 * The four modes mirror what the Firestore admin SDK actually emits:
 *   create               → write fails if doc exists; after = payload
 *   set { merge: false } → full replace; pre-state irrelevant
 *   set { merge: true }  → recursive merge of pre-state and payload
 *   update               → top-level keys replace; dot-paths patch nested maps
 *
 * `writeMode` is optional. When omitted, the simulator falls back to the
 * legacy "tc.data IS the full after-state" behavior, which keeps every
 * existing test passing. New tests SHOULD set writeMode whenever the
 * rule reads nested maps or calls getAfter()/existsAfter().
 */
export const WriteModeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('create') }),
  z.object({ kind: z.literal('set'), merge: z.boolean() }),
  z.object({ kind: z.literal('update') }),
  z.object({ kind: z.literal('delete') }),
]);

const ListQueryWrapperSchema = z.custom<SerializedListQueryWrapper>((val) => {
  if (val instanceof RulesValue) return true;
  if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
    const rec = val as Record<string, unknown>;
    if (typeof rec.__type === 'string') {
      return reviveFirestoreNumbers(rec) instanceof RulesValue;
    }
  }
  return false;
});

const ListQueryScalarSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  ListQueryWrapperSchema,
]);

export const ListQueryWhereConstraintSchema = z.object({
  field: z.string(),
  op: z.string(),
  value: z.union([ListQueryScalarSchema, z.array(ListQueryScalarSchema)]),
});

/**
 * Shape of `request.query` (and `where` constraints for static list-query
 * provability, #371) — only populated for `list` operations. Production exposes:
 *   - limit:   the requested page size
 *   - offset:  the start offset within the result set
 *   - orderBy: Map<string, 'ASC' | 'DESC'> mapping ordered field names to directions
 *              (legacy bare field string inputs are normalized to a Map at evaluation time)
 *
 * `where` models query filter clauses (`where(field, op, value)`) used by
 * `proveListQuery` / `evaluateQueryProof` to check whether the rules can
 * statically prove every returnable document is readable ("rules are not filters").
 *
 * Unset `limit`/`offset` read as `null` from rules, and unset `orderBy` reads as `{}`.
 * Tests SHOULD set this whenever the
 * rule under evaluation references `request.query.<x>` or per-document fields
 * on a `list` query.
 */
export const ListQueryOrderDirectionSchema = z.enum(['ASC', 'DESC']);

export const ListQuerySchema = z.object({
  where: z.array(ListQueryWhereConstraintSchema).optional(),
  limit: z.number().optional(),
  offset: z.number().optional(),
  orderBy: z.union([z.record(z.string(), ListQueryOrderDirectionSchema), z.string()]).optional(),
});

export const TestCaseSchema = z.strictObject({
  description: z.string().describe('Human-readable description of what this test verifies'),
  expectation: z.enum(['ALLOW', 'DENY']).describe('Expected outcome'),
  method: z.enum(FIRESTORE_METHODS).describe('Firestore method to test'),
  path: z.string().describe('Document path, e.g. "users/alice"'),
  auth: z.union([TestIdentitySchema, z.null()]).optional().describe('Auth context; null or omitted for unauthenticated'),
  data: z.record(z.string(), z.unknown()).optional().describe('request.resource.data for write operations'),
  resource: z.record(z.string(), z.unknown()).optional().describe('Existing document data (resource.data)'),
  functionMocks: z.array(FunctionMockSchema).optional().describe('Mock get()/exists() calls in rules'),
  /**
   * Optional `request.query` payload for `list` operations only. Populating
   * this is the only way to satisfy rules that read `request.query.limit /
   * .offset / .orderBy` — without it, the field read returns null and a
   * naive `request.query.limit < 100` evaluates as `null < 100 → false → DENY`.
   * Ignored for non-list methods.
   */
  query: ListQuerySchema.optional().describe('request.query payload (list ops only): limit/offset/orderBy.'),
  /**
   * Override for `request.time` (REBUILD_PLAN.md Item 0.F). ISO-8601 string.
   * Defaults to wallclock when omitted — but date-gated rules then evaluate
   * non-deterministically across CI runs. Set this whenever the rule under
   * test references `request.time`.
   */
  requestTime: z
    .string()
    .refine(isIsoInstant, { message: `requestTime must be ${ISO_INSTANT_FORM}` })
    .optional()
    .describe('Override for request.time (ISO-8601 with Z or an offset). Defaults to wallclock.'),
  /**
   * Optional explicit write semantics (REBUILD_PLAN.md Item 0.D / Item 7).
   * When set, the simulator runs `projectAfterState(writeMode, resource, data)`
   * to derive both `request.resource.data` AND the value `getAfter(path)`
   * returns. When omitted, the simulator preserves legacy behavior:
   * `tc.data` IS the after-state.
   */
  writeMode: WriteModeSchema.optional().describe('Optional write-mode override; controls update merge semantics and getAfter() projection.'),
  // A misspelled field would otherwise be dropped, and the case would ask a
  // different question than its author wrote (FS2-CON-2).
});

// ---- API wire types (not exported to agents) ----

export interface ApiTestCase {
  expectation: 'ALLOW' | 'DENY';
  expressionReportLevel?: ExpressionReportLevel;
  request: {
    auth: { uid: string; token: Record<string, unknown> } | undefined;
    method: string;
    path: string;
    resource?: { data: Record<string, unknown> };
    query?: ListQuery;
    /** ISO-8601 — forwarded from `TestCase.requestTime` (Item 0.F). */
    time?: string;
  };
  resource?: { data: Record<string, unknown> };
  functionMocks?: ApiFunctionMock[];
}

export interface ApiFunctionMock {
  function: 'get' | 'exists';
  args: Array<{ exactValue: string }>;
  result: { value: { data: Record<string, unknown> } } | { value: boolean } | undefined;
}

// ---- Simplified → API format conversion ----

export interface BuildApiTestCaseOptions {
  expressionReportLevel?: ExpressionReportLevel;
}

/**
 * `request.resource.data` as the simulator binds it (`buildContext` in
 * `simulator/handler.ts`), so both engines see the same incoming document
 * (FS2-SIM-10). A create or update always carries one: with a `writeMode`, the
 * document the write leaves, from the existing `resource` and the case data
 * through the simulator's own `projectAfterState`; without one, the case
 * data. Any other method carries the case data when the case gives some.
 */
function incomingDocument(tc: TestCase): Record<string, unknown> | undefined {
  const isWrite = tc.method === 'create' || tc.method === 'update';
  if (!isWrite) return tc.data;
  if (!tc.writeMode) return tc.data ?? {};
  return projectAfterState(tc.writeMode, tc.resource ?? null, tc.data ?? {}) ?? {};
}

function containsServerTimestamp(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(containsServerTimestamp);
  if (isUnescapedServerTimestampSentinel(value)) return true;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.values(value as Record<string, unknown>).some(containsServerTimestamp);
}

function resolveWireServerTimestamps(value: unknown, serverTime: Timestamp): unknown {
  if (Array.isArray(value)) return value.map((item) => resolveWireServerTimestamps(item, serverTime));
  if (value === null || typeof value !== 'object') return value;
  if (isUnescapedServerTimestampSentinel(value)) return serverTime;
  const unescapedTag = Symbol.for('pyric.unescapedMap');
  const isUnescaped = (value as Record<symbol, unknown>)[unescapedTag] === true;
  const record = value as Record<string, unknown>;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    Object.defineProperty(out, k, {
      value: resolveWireServerTimestamps(v, serverTime),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  if (isUnescaped) {
    Object.defineProperty(out, unescapedTag, { value: true });
  }
  return out;
}

/**
 * The Rules Test API request for one case.
 *
 * @throws {TypeError} for a case the simulator would read as a different
 *   request: a `create` case naming an existing `resource`, a malformed
 *   `requestTime`, or a value with no form the Rules Test API reads as its
 *   type (bytes, vectors).
 */
export function buildApiTestCase(tc: TestCase, opts: BuildApiTestCaseOptions = {}): ApiTestCase {
  const refusal = createResourceRefusal(tc) ?? requestTimeRefusal(tc.requestTime);
  if (refusal) throw new TypeError(refusal);
  const normalizedAuth = tc.auth ? normalizeAuthState(tc.auth) : null;
  const request: ApiTestCase['request'] = {
    auth: normalizedAuth === null
      ? undefined
      : { uid: normalizedAuth.uid, token: normalizedAuth.token ?? {} },
    // Firestore rules engine expects request.method as a short verb
    // ('get' | 'list' | 'create' | 'update' | 'delete'). Sending the full
    // gRPC method string (firestore.googleapis.com/.../GetDocument) makes
    // the engine fail to map the request to any allow rule, so every
    // ALLOW-expectation test case silently returns DENY. Discovered by
    // the production-parity smoke test against the live Rules Test API.
    method: tc.method,
    path: normalizeDocPath(tc.path),
  };

  const incoming = incomingDocument(tc);
  let resolvedServerTime: Timestamp | undefined;
  if (incoming) {
    if (containsServerTimestamp(incoming)) {
      resolvedServerTime = tc.requestTime
        ? Timestamp.fromIsoString(tc.requestTime)
        : Timestamp.fromMillis(Date.now());
      request.resource = {
        data: encodeWireDocument(
          resolveWireServerTimestamps(incoming, resolvedServerTime) as Record<string, unknown>,
          'data',
        ),
      };
    } else {
      request.resource = { data: encodeWireDocument(incoming, 'data') };
    }
  }

  if (tc.requestTime) {
    request.time = tc.requestTime;
  } else if (resolvedServerTime) {
    request.time = resolvedServerTime.toString();
  }

  if (tc.query) {
    const { where: _where, ...wireQuery } = tc.query;
    if (Object.keys(wireQuery).length > 0 || tc.query.where === undefined) {
      request.query = wireQuery;
    }
  }

  const result: ApiTestCase = {
    expectation: tc.expectation,
    request,
  };

  if (opts.expressionReportLevel) {
    result.expressionReportLevel = opts.expressionReportLevel;
  }

  if (tc.resource) {
    result.resource = { data: encodeWireDocument(tc.resource, 'resource') };
  }

  if (tc.functionMocks && tc.functionMocks.length > 0) {
    result.functionMocks = tc.functionMocks.map(buildFunctionMock);
  }

  return result;
}

// ═══════════════════════════════════════════════════════════════
// Storage rules test surface
// ═══════════════════════════════════════════════════════════════
//
// Storage rules ride the SAME `projects.test` endpoint as Firestore
// (live-confirmed against firebaserules.googleapis.com/v1/projects/<p>:test),
// but the request shape is Storage-shaped, not Firestore-shaped:
//   - the ruleset header is `service firebase.storage`
//   - the path is a resource name `/b/{bucket}/o/{object}` (NOT the
//     `/databases/(default)/documents/...` Firestore prefix)
//   - `method` is a short verb (get/list/create/update/delete)
//   - `resource` carries `size`/`contentType`/`metadata` directly, with no
//     `.data` wrapper (production tolerates `size` as a string too)
//   - cross-service function mocks use the QUALIFIED names `firestore.get` /
//     `firestore.exists` (Firestore-internal mocks use the bare `get`/`exists`);
//     and — same fix as `buildFunctionMock` — an `exists()` mock must send a
//     bool `{ value: true/false }`, never a map, or the API rejects it and the
//     mock silently resolves to DENY.
//
// These builders live BESIDE the Firestore ones and share nothing mutable with
// them, so adding the Storage surface can't regress Firestore.

/** The rules methods a Storage test case may exercise — short verbs only.
 *  The coarse umbrellas (`read`/`write`) are a GRANT-side vocabulary; a
 *  request is always one precise granular verb. */
export const STORAGE_TEST_METHODS = ['get', 'list', 'create', 'update', 'delete'] as const;
export type StorageTestMethod = (typeof STORAGE_TEST_METHODS)[number];

/** Default bucket used when a case omits one. The bucket name is opaque to
 *  the rules engine (matched by the `{bucket}` path param), so any stable
 *  value works; keep it constant so observation paths are reproducible. */
export const DEFAULT_STORAGE_BUCKET = 'demo-pyric.appspot.com';

/**
 * `request.resource.*` / `resource.*` binding shape the Storage rules language
 * sees.
 *
 * This is ALSO the wire shape: the production Rules Test API takes the
 * `resource` field of a test case as a LITERAL MAP and derives nothing from the
 * request path — live-probed, a case that sends `{ size }` and whose rule reads
 * `resource.name` gets "Property name is undefined on object." and DENIES.
 * So every field a scenario's rule reads must be supplied here explicitly.
 *
 * Types follow production: `timeCreated` / `updated` are TIMESTAMPS and must be
 * ISO-8601 strings (sending epoch millis is rejected with "Unsupported
 * operation error. Received: int < timestamp"); `generation` /
 * `metageneration` are ints.
 */
export interface StorageResourceShape {
  size?: number;
  contentType?: string;
  metadata?: Record<string, string>;
  /** Full object path within the bucket (`uploads/pic.png`) — GCS object-name
   *  semantics, NOT the client SDK's last-path-segment `name`. */
  name?: string;
  bucket?: string;
  /** ISO-8601. Production types it `timestamp`. */
  timeCreated?: string;
  /** ISO-8601. Production types it `timestamp`. The language has NO
   *  `timeUpdated` field — this is the update-time field. */
  updated?: string;
  generation?: number;
  metageneration?: number;
  md5Hash?: string;
  crc32c?: string;
  etag?: string;
  contentDisposition?: string;
  contentEncoding?: string;
  contentLanguage?: string;
  cacheControl?: string;
}

export const StorageFunctionMockSchema = z.object({
  function: z.enum(['get', 'exists']).describe('Cross-service Firestore function to mock'),
  path: z.string().describe('Firestore document path in collection/doc form, e.g. "users/alice"'),
  result: z.union([z.record(z.string(), z.unknown()), z.boolean()]).describe('Document fields for get, boolean for exists'),
});
export type StorageFunctionMock = z.infer<typeof StorageFunctionMockSchema>;

/**
 * A single Storage rules conformance case. Mirrors the Firestore {@link TestCase}
 * but with the Storage request shape. `path` is the OBJECT path within the
 * bucket (e.g. `"images/alice.png"`); `normalizeStoragePath` lifts it to the
 * `/b/{bucket}/o/{object}` resource name that BOTH the production API and the
 * in-process evaluator match against.
 */
export interface StorageTestCase {
  description: string;
  expectation: 'ALLOW' | 'DENY';
  method: StorageTestMethod;
  /** Object path within the bucket, e.g. `"images/alice.png"`. */
  path: string;
  /** Bucket name; defaults to {@link DEFAULT_STORAGE_BUCKET}. */
  bucket?: string;
  /** Auth context; `null`/omitted for anonymous. */
  auth?: TestIdentity | null;
  /** `request.resource` — the about-to-write object (writes only). */
  resource?: StorageResourceShape;
  /** `resource` — the existing object. `null`/omitted means no object yet
   *  (the create case), which the evaluator reads as `resource == null`. */
  existingResource?: StorageResourceShape | null;
  /** Override for `request.time` (ISO-8601). Set whenever the rule reads
   *  `request.time`, so date-gated cases are deterministic. */
  requestTime?: string;
  /** Cross-service `firestore.get()/exists()` mocks. */
  functionMocks?: StorageFunctionMock[];
  /**
   * Marks a case whose in-process EVALUATOR verdict is KNOWN to diverge from
   * production because the evaluator does not implement the feature the rule
   * uses (e.g. `resource.timeCreated`). The capture still records production's
   * real verdict; the replay suite records but does NOT assert these, exactly
   * as the Firestore replay skips its simulator's `UNSUPPORTED` abstentions.
   * The string is the reason, for the record.
   */
  knownGap?: string;
}

export interface StorageApiFunctionMock {
  /** QUALIFIED cross-service name: `firestore.get` / `firestore.exists`. */
  function: string;
  args: Array<{ exactValue: string }>;
  result: { value: { data: Record<string, unknown> } } | { value: boolean } | undefined;
}

export interface StorageApiTestCase {
  expectation: 'ALLOW' | 'DENY';
  request: {
    auth: { uid: string; token: Record<string, unknown> } | undefined;
    method: string;
    path: string;
    /** ISO-8601 — forwarded from `StorageTestCase.requestTime`. */
    time?: string;
    /** `request.resource` for writes. */
    resource?: StorageResourceShape;
  };
  /** Existing-object `resource`. */
  resource?: StorageResourceShape;
  functionMocks?: StorageApiFunctionMock[];
}

/**
 * Lift an object path to the Storage resource-name form the rules engine and
 * the evaluator both match against: `/b/{bucket}/o/{object}`. A path that is
 * already absolute has its leading slash stripped before the object segment so
 * `"images/x"` and `"/images/x"` normalize identically.
 */
export function normalizeStoragePath(objectPath: string, bucket: string = DEFAULT_STORAGE_BUCKET): string {
  if (objectPath.startsWith('/b/') && objectPath.includes('/o/')) return objectPath;
  const clean = objectPath.startsWith('/') ? objectPath.slice(1) : objectPath;
  return `/b/${bucket}/o/${clean}`;
}

/** Convert a {@link StorageTestCase} into the production Rules Test API wire
 *  shape. Symmetric with {@link buildApiTestCase} for Firestore. */
export function buildStorageApiTestCase(tc: StorageTestCase): StorageApiTestCase {
  const normalizedAuth = tc.auth ? normalizeAuthState(tc.auth) : null;
  const request: StorageApiTestCase['request'] = {
    auth: normalizedAuth === null
      ? undefined
      : { uid: normalizedAuth.uid, token: normalizedAuth.token ?? {} },
    // Short verb — same class of bug as Firestore's request.method: sending
    // anything but get/list/create/update/delete makes the engine map the
    // request to no allow rule, silently denying every ALLOW case.
    method: tc.method,
    path: normalizeStoragePath(tc.path, tc.bucket),
  };
  if (tc.resource) request.resource = tc.resource;
  if (tc.requestTime) request.time = tc.requestTime;

  const result: StorageApiTestCase = { expectation: tc.expectation, request };
  if (tc.existingResource) result.resource = tc.existingResource;
  if (tc.functionMocks && tc.functionMocks.length > 0) {
    result.functionMocks = tc.functionMocks.map(buildStorageFunctionMock);
  }
  return result;
}

/**
 * Build a cross-service Firestore function mock for a Storage ruleset. Unlike
 * the Firestore-internal {@link buildFunctionMock} (bare `get`/`exists`), a
 * Storage rule reaching into Firestore names the function with its service
 * QUALIFIER — `firestore.get` / `firestore.exists` — live-confirmed against the
 * production endpoint. The `exists()` result is a bool `{ value }`, never the
 * `{ value: { data } }` map shape (the same fix `buildFunctionMock` carries):
 * a map there is rejected with a bool/map type error and silently denies.
 */
export function buildStorageFunctionMock(mock: StorageFunctionMock): StorageApiFunctionMock {
  const fnName = mock.function === 'get' ? 'firestore.get' : 'firestore.exists';
  // The rule's path literal resolves to the full Firestore resource name
  // (/databases/(default)/documents/<doc>); the mock's exactValue must match
  // it. `normalizeDocPath` produces exactly that from the collection/doc form.
  const normalizedPath = normalizeDocPath(mock.path);
  const result: StorageApiFunctionMock = {
    function: fnName,
    args: [{ exactValue: normalizedPath }],
    result: undefined,
  };
  if (mock.function === 'get') {
    result.result = { value: { data: mock.result as Record<string, unknown> } };
  } else {
    result.result = { value: mock.result === true };
  }
  return result;
}

export function buildFunctionMock(mock: FunctionMock): ApiFunctionMock {
  // Function name must be the short verb ('get' | 'exists') — the same class
  // of bug as request.method. The Rules Test API rejects 'firestore.get' /
  // 'firestore.exists' as not matching any service-declared function, so the
  // mock is ignored and the real get() returns null → rule denies.
  const fnName = mock.function === 'get' ? 'get' : 'exists';
  const normalizedPath = normalizeDocPath(mock.path);

  const result: ApiFunctionMock = {
    function: fnName,
    args: [{ exactValue: normalizedPath }],
    result: undefined,
  };

  if (mock.function === 'get') {
    const doc = encodeWireDocument(mock.result as Record<string, unknown>, `functionMocks(${mock.path}).result`);
    result.result = { value: { data: doc } };
  } else {
    // exists() returns a bool, not a map. Sending the map shape used for
    // get() here — { value: { data: {} } } / undefined — makes the
    // production Rules Test API reject the mock with "Type error.
    // Received: [map] Expected: [bool]", which silently resolves to DENY
    // and poisons every observation that mocks exists() to true.
    // Live-verified fix: emit a bool value directly.
    result.result = { value: mock.result === true };
  }

  return result;
}
