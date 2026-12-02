/**
 * Rule-enforcement helper shared by every gated operation. Pulled
 * out so `upload.ts`, `download.ts`, and `metadata.ts` don't each
 * grow their own copy of the same dispatch.
 *
 * Behavior:
 *   - No rules configured -> deny. Matches Firebase production fail-closed
 *     security invariants: bare `getStorage` with no `rules` option
 *     rejects client operations with `storage/unauthorized`.
 *   - A bucket with no rules deployed in permissive mode -> allow, with no
 *     rule evaluated: the event says the bucket is open by its default
 *     policy rather than naming a synthetic rule.
 *   - Rules configured -> call `evaluateStorageRules`. Throw
 *     `storage/unauthorized` with the evaluator's `reasons` joined
 *     into the message on denial.
 *
 * `listAll` DOES call this (ST-B2): Firebase Storage's `read`
 * permission governs both download and list, so `list.ts` enforces a
 * `read` check on the scanned prefix path. A previous v1 scope build
 * silently bypassed list -- that contradicted the rules-enforcement
 * contract (a denied tree was still enumerable). When no rules are
 * configured the check fails closed (default-deny).
 *
 * Studio observability (storage-denial-events): every enforcement
 * decision -- allow, deny, AND admin-plane bypass -- lands on the
 * unified sandbox `onEvent`/`history()` stream as a `kind: 'operation'`
 * event, mirroring RTDB's `emitOperation` (see
 * `src/database/sandbox/backend.ts`) and Firestore's `RequestEvent`
 * deny path. Before this, a rules-denied storage op threw a plain
 * `StorageError` with NO trace on the event stream -- invisible to
 * Studio's Traffic surface and the rules inspector. Field names are
 * chosen to match RTDB's `SandboxOperationEvent` exactly (`result`,
 * `reasons`, `rules.engine`/`.reason`, `origin`) so Traffic/inspector
 * work without Studio-side changes. The storage evaluator returns a
 * flat `{ allowed, reasons[] }` -- no rule index/position is tracked --
 * so `rules.matchedRule`/`.ruleIndex` are always omitted rather than
 * fabricated.
 *
 * Emission is additive and best-effort: a throw from the emit path
 * never blocks the real allow/deny control flow, and a denial still
 * throws `StorageError` exactly as before -- the error contract to
 * app code is unchanged.
 */
import { getClock } from '../sandbox/clock.js';
import { emitSandboxEvent, makeSandboxOperationEvent } from '../sandbox/internal/sandbox-impl.js';
import type { EventProvenance, Sandbox } from 'pyric/sandbox';
import { getAuthLens } from '../sandbox/internal/auth-lens.js';
import {
  addressesDefaultBucket,
  DEFAULT_STORAGE_BUCKET,
  noticeUndeployedStorageBucket,
  storageOperationProvenance,
  storageRulesInForce,
  type CrossServiceIam,
  type StorageRulesInForce,
  type StorageService,
  type Target,
} from './service.js';
import {
  emptyStorageObservation,
  evaluateStorageRules,
  RuleEvalError,
  bindRulesBucket,
  rulesBucketName,
  type EvaluationInput,
  type FirestoreLookup,
  type StorageEvaluationObservation,
  type StorageRequestResource,
  type StorageResource,
  type StorageRules,
} from '@pyric/rules/internal/storage';
import { unauthorized } from './errors.js';

/**
 * `request.resource` and existing `resource` bindings captured beside a denied
 * Storage operation event for `pyric verify` replay, kept off the live Traffic
 * / Studio `SandboxOperationEvent.detail` payload.
 */
export interface RecordedStorageDeniedWrite {
  requestResource?: StorageRequestResource;
  resource?: StorageResource;
}

interface DeniedWriteStore {
  byEvent: Map<string, RecordedStorageDeniedWrite>;
  pruneAt: number;
}

type HistoryBearingSandbox = Pick<Sandbox, 'history'>;

const DENIED_WRITES_KEY = Symbol.for('pyric.storage.denied-writes');
const MIN_DENIED_WRITES_PRUNE_AT = 256;

const globalDeniedWrites = globalThis as {
  [DENIED_WRITES_KEY]?: WeakMap<HistoryBearingSandbox, DeniedWriteStore>;
};
const STORAGE_DENIED_WRITES: WeakMap<HistoryBearingSandbox, DeniedWriteStore> =
  (globalDeniedWrites[DENIED_WRITES_KEY] ??= new WeakMap());

function pruneDeniedWrites(sandbox: HistoryBearingSandbox, store: DeniedWriteStore): void {
  const held = new Set(sandbox.history().map((event) => event.id));
  for (const id of store.byEvent.keys()) {
    if (!held.has(id)) store.byEvent.delete(id);
  }
  store.pruneAt = Math.max(MIN_DENIED_WRITES_PRUNE_AT, store.byEvent.size * 2);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function copyStorageMetadata(metadata: unknown): Record<string, string> | null | undefined {
  if (metadata === undefined) return undefined;
  if (metadata === null) return null;
  if (!isPlainRecord(metadata)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(metadata)) {
    if (typeof raw !== 'string') continue;
    // Preserve metadata keys and values verbatim without mutating `out` prototype on `__proto__`.
    Object.defineProperty(out, key, {
      value: raw,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
}

function optionalHeader(rawValue: unknown): string | undefined {
  return typeof rawValue === 'string' ? rawValue : undefined;
}

function nullableHeader(rawValue: unknown): string | null | undefined {
  return rawValue === null ? null : optionalHeader(rawValue);
}

function normalizeStorageRequestResource(raw: unknown): StorageRequestResource | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (typeof raw.size !== 'number' || !Number.isFinite(raw.size)) return undefined;
  const out: StorageRequestResource = { size: raw.size };

  if (typeof raw.name === 'string') out.name = raw.name;
  if (typeof raw.bucket === 'string') out.bucket = raw.bucket;

  const contentType = optionalHeader(raw.contentType);
  if (contentType !== undefined) out.contentType = contentType;
  const contentDisposition = nullableHeader(raw.contentDisposition);
  if (contentDisposition !== undefined) out.contentDisposition = contentDisposition;
  const contentEncoding = nullableHeader(raw.contentEncoding);
  if (contentEncoding !== undefined) out.contentEncoding = contentEncoding;
  const contentLanguage = nullableHeader(raw.contentLanguage);
  if (contentLanguage !== undefined) out.contentLanguage = contentLanguage;
  const cacheControl = nullableHeader(raw.cacheControl);
  if (cacheControl !== undefined) out.cacheControl = cacheControl;
  if (raw.metadata === null || isPlainRecord(raw.metadata)) {
    const metadata = copyStorageMetadata(raw.metadata);
    if (metadata !== undefined) out.metadata = metadata;
  }
  if (raw.generation === null || (typeof raw.generation === 'number' && Number.isFinite(raw.generation))) {
    out.generation = raw.generation;
  }
  if (raw.metageneration === null || (typeof raw.metageneration === 'number' && Number.isFinite(raw.metageneration))) {
    out.metageneration = raw.metageneration;
  }
  if (typeof raw.md5Hash === 'string') {
    out.md5Hash = raw.md5Hash;
  }
  if (typeof raw.crc32c === 'string') {
    out.crc32c = raw.crc32c;
  }
  if (raw.etag === null || typeof raw.etag === 'string') {
    out.etag = raw.etag;
  }
  return out;
}

function normalizeStorageResource(raw: unknown): StorageResource | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (typeof raw.size !== 'number' || !Number.isFinite(raw.size)) return undefined;
  const out: StorageResource = { size: raw.size };

  if (typeof raw.name === 'string') out.name = raw.name;
  if (typeof raw.bucket === 'string') out.bucket = raw.bucket;
  const contentType = optionalHeader(raw.contentType);
  if (contentType !== undefined) out.contentType = contentType;
  if (isPlainRecord(raw.metadata)) {
    const metadata = copyStorageMetadata(raw.metadata);
    if (metadata !== null && metadata !== undefined) out.metadata = metadata;
  }
  if (typeof raw.timeCreated === 'string') out.timeCreated = raw.timeCreated;
  if (typeof raw.updated === 'string') out.updated = raw.updated;
  if (typeof raw.generation === 'number' && Number.isFinite(raw.generation)) {
    out.generation = raw.generation;
  }
  if (typeof raw.metageneration === 'number' && Number.isFinite(raw.metageneration)) {
    out.metageneration = raw.metageneration;
  }
  if (typeof raw.md5Hash === 'string') out.md5Hash = raw.md5Hash;
  if (typeof raw.crc32c === 'string') out.crc32c = raw.crc32c;
  if (typeof raw.etag === 'string') out.etag = raw.etag;
  const contentDisposition = optionalHeader(raw.contentDisposition);
  if (contentDisposition !== undefined) out.contentDisposition = contentDisposition;
  const contentEncoding = optionalHeader(raw.contentEncoding);
  if (contentEncoding !== undefined) out.contentEncoding = contentEncoding;
  const contentLanguage = optionalHeader(raw.contentLanguage);
  if (contentLanguage !== undefined) out.contentLanguage = contentLanguage;
  const cacheControl = optionalHeader(raw.cacheControl);
  if (cacheControl !== undefined) out.cacheControl = cacheControl;
  return out;
}

/**
 * Validate and copy a recorded or persisted denied Storage write entry,
 * allowlisting known fields on `request.resource` and `resource`.
 */
export function normalizeRecordedStorageDeniedWrite(
  raw: unknown,
): RecordedStorageDeniedWrite | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const requestResource = normalizeStorageRequestResource(raw.requestResource);
  const resource = normalizeStorageResource(raw.resource);
  if (requestResource === undefined && resource === undefined) return undefined;
  const out: RecordedStorageDeniedWrite = {};
  if (requestResource !== undefined) out.requestResource = requestResource;
  if (resource !== undefined) out.resource = resource;
  return out;
}

function recordStorageDeniedWrite(
  sandbox: HistoryBearingSandbox,
  eventId: string,
  input: EvaluationInput,
): void {
  const normalized = normalizeRecordedStorageDeniedWrite({
    requestResource: input.request.resource,
    resource: input.resource ?? undefined,
  });
  if (normalized === undefined) return;
  let store = STORAGE_DENIED_WRITES.get(sandbox);
  if (store === undefined) {
    store = { byEvent: new Map(), pruneAt: MIN_DENIED_WRITES_PRUNE_AT };
    STORAGE_DENIED_WRITES.set(sandbox, store);
  } else if (store.byEvent.size >= store.pruneAt) {
    pruneDeniedWrites(sandbox, store);
  }
  store.byEvent.set(eventId, normalized);
}

/**
 * Resource bindings recorded for denied Storage operations on `sandbox`, keyed
 * by `SandboxOperationEvent.id` and pruned to events still retained in
 * `sandbox.history()`.
 */
export function storageDeniedWrites(
  sandbox: HistoryBearingSandbox,
): ReadonlyMap<string, RecordedStorageDeniedWrite> {
  const store = STORAGE_DENIED_WRITES.get(sandbox);
  if (store === undefined) return new Map();
  pruneDeniedWrites(sandbox, store);
  return store.byEvent;
}

/**
 * Restore denied-write bindings onto a freshly hydrated worker sandbox for
 * events present in `sandbox.history()`.
 */
export function primeStorageDeniedWrites(
  sandbox: HistoryBearingSandbox,
  deniedWrites: Record<string, RecordedStorageDeniedWrite> | undefined,
): void {
  if (!isPlainRecord(deniedWrites)) return;
  const held = new Set(sandbox.history().map((event) => event.id));
  if (held.size === 0) return;
  let store = STORAGE_DENIED_WRITES.get(sandbox);
  for (const [eventId, entry] of Object.entries(deniedWrites)) {
    if (!held.has(eventId)) continue;
    const normalized = normalizeRecordedStorageDeniedWrite(entry);
    if (normalized === undefined) continue;
    if (store === undefined) {
      store = { byEvent: new Map(), pruneAt: MIN_DENIED_WRITES_PRUNE_AT };
      STORAGE_DENIED_WRITES.set(sandbox, store);
    }
    store.byEvent.set(eventId, normalized);
  }
  if (store !== undefined) {
    store.pruneAt = Math.max(MIN_DENIED_WRITES_PRUNE_AT, store.byEvent.size * 2);
  }
}

/** What {@link enforceRules} records besides deciding. */
export interface EnforceOptions {
  /**
   * `'denials'` records only a denial. An early check of an operation that a
   * later check decides again passes it, so the stream shows one decision
   * per operation: a chunked upload checks at its start and as it lands.
   */
  record?: 'every-decision' | 'denials';
  /**
   * Consulted when an early check denies (`!result.allowed`). Returning `true`
   * suppresses the premature denial so the commit-time check (once streamed
   * payload digests exist) makes the authoritative decision.
   */
  deferDenial?: (
    rules: StorageRules,
    canonicalInput: EvaluationInput,
    observation: StorageEvaluationObservation,
  ) => boolean;
}

export function enforceRules(
  service: StorageService,
  input: EvaluationInput,
  target?: Target,
  provenance?: EventProvenance,
  { record = 'every-decision', deferDenial }: EnforceOptions = {},
): void {
  const boundProvenance = target?.kind === 'sandbox'
    ? storageOperationProvenance(target, provenance)
    : provenance;
  const recordsAllow = record === 'every-decision';
  // Where an allow or admin bypass is recorded; nowhere when only denials are.
  const allowTarget = recordsAllow ? target : undefined;
  // Admin plane (internal `getAdminStorageSandbox` handles): rules are
  // bypassed entirely -- firebase-admin semantics. See `SandboxTarget.admin`.
  // Rules never ran; the event still lands so Studio can show the op, with
  // `result: 'not-applicable'` + `origin: 'admin'` -- the same shape RTDB's
  // admin plane (`adminSet`/`adminGet`/...) emits, with an explicit
  // bypass disposition independent of source or auth-lens presentation.
  const isAdminPlane = target?.kind === 'sandbox' && (
    target.admin === true || (target.currentAuth !== undefined && getAuthLens()?.mode === 'admin')
  );
  if (isAdminPlane) {
    emitOperation(allowTarget, input, 'not-applicable', undefined, 'admin', false, boundProvenance);
    return;
  }
  const inForce = rulesFor(service, target);
  if (
    target !== undefined &&
    !addressesDefaultBucket(target) &&
    ((inForce.kind === 'open' && inForce.undeployed !== false) || inForce.kind === 'locked')
  ) {
    noticeUndeployedStorageBucket(target.sandbox, inForce.bucket, service.defaultPolicy);
  }
  if (inForce.kind !== 'rules' && inForce.kind !== 'open') {
    const reason = noRulesReason(inForce);
    emitOperation(target, input, 'deny', [reason], 'user', false, boundProvenance);
    throw unauthorized(input.request.method, input.request.path, ` \u2014 ${reason}`, deniedBucketName(target));
  }
  if (input.request.method === 'update' && !input.resource) {
    const reason = 'Client updateMetadata requires an existing object to synthesize request.resource.';
    emitOperation(target, input, 'deny', [reason], 'user', inForce.kind === 'rules', boundProvenance);
    throw unauthorized(input.request.method, input.request.path, ` - ${reason}`, deniedBucketName(target));
  }
  if (inForce.kind === 'open') {
    const reason = openBucketReason(inForce.bucket, inForce.undeployed !== false);
    emitOperation(allowTarget, input, 'allow', [reason], 'user', false, boundProvenance, 'allow');
    return;
  }
  const evaluationInput = target ? withCanonicalRulesPath(input, target) : input;
  // `request.time` is the sandbox's clock when the caller has a sandbox handle,
  // so a `request.time < timestamp.date(...)` rule flips with it. A pure
  // evaluation with no target keeps the evaluator's own wall-clock default.
  const requestTime = target ? getClock(target.sandbox).date() : undefined;
  let observation: StorageEvaluationObservation | undefined;
  if (deferDenial !== undefined) {
    observation = { ...emptyStorageObservation(), evaluatedAllows: [] };
  }
  const result = evaluateStorageRules(
    inForce.rules,
    evaluationInput,
    requestTime,
    firestoreLookupFor(target, service.crossServiceIam),
    observation,
  );
  if (!result.allowed) {
    if (deferDenial !== undefined && observation !== undefined) {
      if (deferDenial(inForce.rules, evaluationInput, observation)) {
        return;
      }
    }
    emitOperation(target, input, 'deny', result.reasons, 'user', true, boundProvenance);
    const detail = result.reasons.length > 0 ? ` \u2014 ${result.reasons.join('; ')}` : '';
    throw unauthorized(input.request.method, input.request.path, detail, deniedBucketName(target));
  }
  emitOperation(allowTarget, input, 'allow', result.reasons, 'user', true, boundProvenance);
}

/** The name a denial gives the bucket: the one its rules saw, when the request came through a sandbox handle. */
function deniedBucketName(target: Target | undefined): string | undefined {
  if (target?.kind !== 'sandbox') return undefined;
  return rulesBucketName(target.bucket, target.bucketName);
}

/** The rules a request is checked against: its bucket's, through a sandbox handle. */
function rulesFor(service: StorageService, target: Target | undefined): StorageRulesInForce {
  if (target !== undefined) return storageRulesInForce(service, target);
  if (service.rules) return { kind: 'rules', rules: service.rules };
  if (service.defaultPolicy === 'allow') {
    return { kind: 'open', bucket: DEFAULT_STORAGE_BUCKET, undeployed: false };
  }
  return { kind: 'none' };
}

/** Why a request to a bucket with no rules deployed is allowed in permissive mode. */
function openBucketReason(bucket: string, undeployed = true): string {
  if (!undeployed) {
    return 'No Storage rules configured; permissive mode allows every client operation.';
  }
  return `Storage bucket "${bucket}" has no rules deployed in firebase.json; permissive mode allows every client operation on it.`;
}

/** Why a request with no rules to check denies. A locked bucket names the fix. */
function noRulesReason(inForce: Exclude<StorageRulesInForce, { kind: 'rules' | 'open' }>): string {
  if (inForce.kind === 'none') return 'No Storage rules configured; default deny.';
  if (inForce.kind === 'second-default') {
    return `Storage bucket "${inForce.bucket}" is a second default bucket in this sandbox, which already serves "${inForce.defaultBucket}" as its default bucket, so pyric denies every client operation on it rather than share that bucket's objects. Give each app the same storageBucket, or open the other bucket with getStorage(app, "gs://${inForce.bucket}").`;
  }
  const { bucket } = inForce;
  return `Storage bucket "${bucket}" has no rules deployed in firebase.json, so pyric denies every client operation on it. Add {"bucket": "${bucket}", "rules": "<file>"} to the storage array.`;
}

/**
 * Firebase's modular Storage SDK exposes object-relative references, while
 * Storage Rules match those objects below `/b/{bucket}/o`, under the bucket's
 * real name. Keep the public reference, persistence key, errors, and emitted
 * Traffic path object-relative; canonicalize only the evaluator input at this
 * boundary, under the name the caller knows the bucket by.
 */
function withCanonicalRulesPath(input: EvaluationInput, target: Target): EvaluationInput {
  return bindRulesBucket(input, target.bucket, rulesBucketName(target.bucket, target.bucketName));
}

/**
 * Build + emit the `SandboxOperationEvent` for one enforcement decision.
 * No-op for bare `StorageService` calls with no `target` (unit tests that drive
 * `enforceRules` directly without a sandbox handle).
 */
function emitOperation(
  target: Target | undefined,
  input: EvaluationInput,
  result: 'allow' | 'deny' | 'not-applicable',
  reasons: string[] | undefined,
  origin: 'user' | 'admin',
  evaluated: boolean,
  provenance: EventProvenance | undefined,
  defaultPolicy?: 'allow',
): void {
  if (!target) return;
  try {
    const detail: Record<string, unknown> = {
      bucket: target.bucket,
      bucketName: rulesBucketName(target.bucket, target.bucketName),
    };
    if (defaultPolicy !== undefined) {
      detail.defaultPolicy = defaultPolicy;
    }
    let rulesDisposition:
      | { kind: 'bypassed'; reason: 'admin' }
      | { kind: 'evaluated'; verdict: 'allow' | 'deny' }
      | { kind: 'not-evaluated'; reason: 'no-rules' };
    if (origin === 'admin') {
      rulesDisposition = { kind: 'bypassed', reason: 'admin' };
    } else if (evaluated) {
      let verdict: 'allow' | 'deny' = 'allow';
      if (result === 'deny') verdict = 'deny';
      rulesDisposition = { kind: 'evaluated', verdict };
    } else {
      rulesDisposition = { kind: 'not-evaluated', reason: 'no-rules' };
    }
    let rules: { engine: 'storage'; reason?: string } | undefined;
    if (evaluated) {
      let joinedReason: string | undefined;
      if (reasons !== undefined && reasons.length > 0) {
        joinedReason = reasons.join('; ');
      }
      rules = { engine: 'storage', reason: joinedReason };
    }
    const operationEvent = makeSandboxOperationEvent({
      at: getClock(target.sandbox).now(),
      service: 'storage',
      method: input.request.method,
      path: input.request.path,
      auth: input.request.auth,
      result,
      origin,
      reasons,
      // The store key, and the name the rules saw it by, so a replay binds
      // the same name (ST-H2-4).
      // A permissive-mode open bucket says so, since no rule decided it.
      detail,
      rulesDisposition,
      rules,
    });
    if (result === 'deny') {
      recordStorageDeniedWrite(target.sandbox, operationEvent.id, input);
    }
    emitSandboxEvent(
      target.sandbox,
      operationEvent,
      { ...provenance, service: 'storage' },
    );
  } catch {
    // Observational -- never let event emission break storage enforcement.
  }
}

/**
 * Build the {@link FirestoreLookup} a rule's `firestore.get()/exists()`
 * calls read from. Only sandbox targets have Firestore data reachable
 * in-process: `sandbox.admin.getDocument` is a SYNCHRONOUS, rules-bypassing
 * in-memory read of the SAME per-sandbox store the user-plane writes to, so
 * the enforcement seam stays synchronous AND the lookup is invoked lazily
 * during evaluation (honoring short-circuit) exactly like production.
 *
 * Calls without a target get no lookup -- a rule that reaches for
 * `firestore.*` there denies "unsupported" rather than false-allowing.
 *
 * `crossServiceIam: 'denied'` models the production project state WITHOUT
 * `roles/firebaserules.firestoreServiceAgent` on the Storage service agent:
 * the lookup capability is still injected (so path validation and laziness
 * behave identically), but every EXECUTED get/exists fails. See
 * {@link crossServiceIamDeniedLookup}.
 */
function firestoreLookupFor(
  target: Target | undefined,
  crossServiceIam: CrossServiceIam,
): FirestoreLookup | undefined {
  if (!target) return undefined;
  return storageFirestoreLookup(target.sandbox, crossServiceIam);
}

/**
 * The lookup one sandbox's Storage rules read `firestore.get()/exists()` from,
 * under one IAM posture.
 *
 * Enforcement is not the only reader of it. A rules simulation asks the same
 * question of the same ruleset without issuing the operation, and a simulation
 * that built its own lookup, or none, would answer a cross-service rule
 * differently from the operation it is meant to predict. So the construction
 * lives here, once, and both paths call it.
 */
export function storageFirestoreLookup(
  sandbox: Sandbox,
  crossServiceIam: CrossServiceIam,
): FirestoreLookup {
  if (crossServiceIam === 'denied') return crossServiceIamDeniedLookup();
  const admin = sandbox.admin;
  return {
    get: (path) => admin.getDocument(path) as Record<string, unknown> | null,
    exists: (path) => admin.getDocument(path) !== null,
  };
}

/**
 * The `crossServiceIam: 'denied'` lookup: every executed
 * `firestore.get()/exists()` throws a {@link RuleEvalError} naming the
 * missing service-agent role, so the rule denies with that reason,
 * mirroring production's IAM-disabled boundary captured by conformance
 * observation `stdlib-realstorage-p3-lookup-budget` (row storage-rules#134):
 * every lookup-executing family DENIES while a short-circuited lookup is
 * never invoked and its rule still ALLOWS. The capture pins only that
 * executed-lookup/short-circuit boundary; how an IAM failure interacts
 * with CEL `&&`/`||` error absorption is NOT pinned by it (no absorption
 * family ran IAM-disabled), so this uses the same absorbable
 * {@link RuleEvalError} class as the existing no-capability deny path.
 *
 * Exported for the conformance replay test
 * (`packages/conformance/test/src/storage-stdlib-real-replay.test.ts`),
 * which runs the captured IAM-disabled matrix against the evaluator with
 * THIS production lookup, not a hand-rolled twin.
 */
export function crossServiceIamDeniedLookup(): FirestoreLookup {
  const fail = (method: 'get' | 'exists'): never => {
    throw new RuleEvalError(
      `firestore.${method}() failed: cross-service Firestore access is not authorized: ` +
        "the Storage service agent lacks roles/firebaserules.firestoreServiceAgent (crossServiceIam: 'denied')",
    );
  };
  return {
    get: () => fail('get'),
    exists: () => fail('exists'),
  };
}
