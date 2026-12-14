import { type DocStore, type DocumentData } from './local-state.js';
import {
  assertServerWriteLimits,
  resolveValueTree,
  type ResolveMethod,
} from './value-resolver.js';
import { makeError, type FirestoreSimError } from './errors.js';
import {
  projectEvaluatedRule,
  renderLegacyDebugMessages,
  SimulateFirestoreRulesHandler,
  Timestamp,
} from '@pyric/rules/internal/firestore-runtime';
import { RulesState } from './rules-state.js';
import {
  isoFromTimestamp,
  SimulatorUnsupportedError,
  unsupportedMessage,
} from './rules-evaluation.js';
import { writeModeForOperation } from './request-events.js';
import type {
  BatchOperationInput,
  BatchResult,
  Operation,
  OperationResult,
  WriteOperation,
} from './writes.js';
import { EventLog } from './event-log.js';
import { FirestoreEventBus } from './event-bus.js';
import { TriggerScope, type TriggeringOps } from './trigger-scope.js';
import { assertNoNestedDeleteField, assertValidMergeFields } from './field-merge.js';
import { generateAutoId } from './auto-id.js';
import { walkForSentinels } from './sentinel-capture.js';
import {
  capturePendingServerTimestamps,
  recordPendingServerTimestamps,
} from './pending-server-timestamps.js';
import { publicWritePayload } from './update-fields.js';
import type {
  Transaction,
  TransactionOptions,
  TransactionResult,
} from './transaction-types.js';
import { WriteRuntime } from './write-runtime.js';
import { BatchWriteExecutor } from './batch-write-executor.js';
import { TransactionWriteExecutor } from './transaction-write-executor.js';
import { SandboxClock } from '../../sandbox/clock.js';

interface WriteEngineHost {
  readonly state: DocStore;
  readonly databaseId?: string;
  notifyListenersForPaths(paths: Set<string>, ops?: TriggeringOps): void;
}

/** Rules-aware Firestore write policy behind the stable LocalEnvironment facade. */
export class WriteEngine {
  private readonly runtime: WriteRuntime;
  private readonly batches: BatchWriteExecutor;
  private readonly transactions: TransactionWriteExecutor;

  constructor(
    host: WriteEngineHost,
    rules: RulesState,
    simulator: SimulateFirestoreRulesHandler,
    eventLog: EventLog,
    events: FirestoreEventBus,
    triggerScope: TriggerScope,
    /** The sandbox's clock, read for every server-set time this produces.
     *  Defaults to a private wall clock for a standalone construction. */
    clock: SandboxClock = new SandboxClock(),
  ) {
    this.runtime = new WriteRuntime(
      host,
      rules,
      simulator,
      eventLog,
      events,
      triggerScope,
      clock,
    );
    this.batches = new BatchWriteExecutor(this.runtime);
    this.transactions = new TransactionWriteExecutor(this.runtime);
  }

  capturePriors(paths: readonly string[]): Record<string, DocumentData | null> {
    return this.runtime.capturePriors(paths);
  }

  applyWrite(
    method: string,
    path: string,
    data?: DocumentData,
    merge?: boolean | { mergeFields: readonly string[] },
  ): FirestoreSimError | null {
    const isMergeMethod = method === 'create' || method === 'update' || method === 'set';
    if (merge !== undefined && merge !== false && isMergeMethod) {
      const mergeFields = merge === true ? undefined : merge.mergeFields;
      this.runtime.state.setMerge(path, data ?? {}, mergeFields);
      return null;
    }
    switch (method) {
      case 'create': {
        const result = this.runtime.state.create(path, data ?? {});
        if (!result.success) {
          return makeError('already-exists', result.error ?? `Document '${path}' already exists`);
        }
        return null;
      }
      case 'update': {
        const result = this.runtime.state.update(path, data ?? {});
        if (!result.success) {
          return makeError('not-found', result.error ?? `Document '${path}' does not exist`);
        }
        return null;
      }
      case 'set':
        this.runtime.state.set(path, data ?? {});
        return null;
      case 'delete':
        this.runtime.state.delete(path);
        return null;
      default:
        return null;
    }
  }
  execute(operation: WriteOperation): OperationResult {
    const { method, path, auth, data, autoId, requestTime: pinnedRequestTime, merge, bypassRules } = operation;
    // Events and errors carry the public payload: a non-merge update as its
    // decoded field tree plus its field paths, never the engine's encoded keys.
    const payload = data ? publicWritePayload(operation, data) : undefined;
    const requestMerge: boolean | { mergeFields: string[] } | undefined =
      merge === true
        ? true
        : merge !== undefined && merge !== false
          ? { mergeFields: [...merge.mergeFields] }
          : undefined;
    const requestPayload =
      payload !== undefined
        ? { ...payload, ...(requestMerge !== undefined ? { merge: requestMerge } : {}) }
        : undefined;
    const detail = bypassRules ? { admin: true } : undefined;

    // Write operations: evaluate rules. Capture only this path's prior state
    // for undo (single write touches one doc); `snapshot[path]` reads below stay
    // valid since the affected path is present, and undo stays O(1) not O(keyspace).
    const snapshot = this.runtime.capturePriors([path]);

    // Item 1: pin a single serverTime for this write. Both the resolver
    // (for any serverTimestamp sentinels in `data`) and the handler (for
    // `request.time`) must see field-equal values, otherwise rules like
    // `data.createdAt == request.time` flake on sub-millisecond drift.
    // Replay engine: `operation.requestTime` (when provided) overrides
    // the sandbox clock so the rule eval re-evaluates against the captured
    // instant, eliminating time-drift on replay.
    const serverTime = pinnedRequestTime ?? Timestamp.fromMillis(this.runtime.clock.now());
    const requestTimeIso = isoFromTimestamp(serverTime);
    const priorForMode = snapshot[path] ?? null;
    const ruleMethod: 'create' | 'update' | 'delete' =
      method === 'set' ? (priorForMode !== null ? 'update' : 'create') : method;
    const writeMode = writeModeForOperation(method, ruleMethod, merge);

    // Resolve the write payload BEFORE rule evaluation so rules see the
    // same shape storage will see (Item 0: write-boundary value-resolve).
    // LocalState will resolve again in applyWrite — converters are
    // required to be idempotent so the second pass is a no-op.
    //
    // Item 2: a converter (e.g., `increment` against a string-typed
    // prior) may throw. Surface as a denial — the agent's rule was
    // never given a chance to evaluate, but the operation is rejected.
    let resolvedData: DocumentData | undefined;
    let testCase: ReturnType<WriteRuntime['buildTestCase']>;
    try {
      const isNonMergeUpdate = method === 'update' && (merge === undefined || merge === false);
      assertServerWriteLimits(path, method, data, { merge });
      resolvedData = data
        ? resolveValueTree(data, {
            path,
            method: (method === 'update' && !isNonMergeUpdate ? 'set' : method) as ResolveMethod,
            prior: this.runtime.state.get(path),
            serverTime,
          })
        : data;
      // FS-B13 — `deleteField()` may only appear at the top level of an
      // `update` (whole field value or dot-path key); nested in a map
      // literal it is invalid and prod throws `invalid-argument` rather than
      // silently destroying the sibling map. (`set`/`create` without merge
      // resolve deleteField via partitionDeletes, which the dispatch below
      // handles; the merge path adds it to the field mask.)
      if (isNonMergeUpdate && resolvedData) {
        assertNoNestedDeleteField(resolvedData);
      }
      const isMergeMethod = method === 'create' || method === 'update' || method === 'set';
      if (isMergeMethod && merge !== undefined && merge !== false && merge !== true) {
        assertValidMergeFields(resolvedData ?? {}, merge.mergeFields);
      }
      testCase = this.runtime.buildTestCase({ ...operation, data: resolvedData }, serverTime);
      if (testCase.data && method !== 'delete') {
        assertServerWriteLimits(path, 'set', testCase.data, { checkDocumentSize: true });
      }
    } catch (e) {
      let msg: string;
      if (e instanceof Error) {
        msg = e.message;
      } else {
        msg = String(e);
      }
      let eventAuth: { uid: string } | null = null;
      if (auth !== null && auth !== undefined) {
        eventAuth = { uid: auth.uid };
      }
      const event = this.runtime.eventLog.append({
        type: 'single', method, path, auth: eventAuth,
        data, allowed: false, priorDocs: snapshot,
        debugMessages: [`FieldValue resolve error: ${msg}`],
      });
      // Issue #307 - pre-rules write validation failures never reached the rules
      // engine, but the user's op still produced a denial. evalMs is 0 because
      // no simulate call happened.
      const priorForError = snapshot[path] ?? null;
      const errorRequest: Parameters<WriteRuntime['emitRequest']>[0] = {
        at: this.runtime.clock.now(),
        evalMs: 0,
        method,
        path,
        auth,
        result: 'deny',
        rulesDisposition: { kind: 'not-evaluated', reason: 'runtime-error' },
        debugMessages: [`FieldValue resolve error: ${msg}`],
        requestTime: requestTimeIso,
        writeMode,
        resourceBefore: { data: priorForError, exists: priorForError !== null },
        origin: 'user',
      };
      if (requestPayload !== undefined) {
        Object.assign(errorRequest, requestPayload);
      } else if (requestMerge !== undefined) {
        errorRequest.merge = requestMerge;
      }
      if (detail !== undefined) {
        errorRequest.detail = detail;
      }
      this.runtime.emitRequest(errorRequest);
      // Item 6: a sentinel-resolution or merge-field validation throw maps to
      // `invalid-argument`.
      return {
        allowed: false,
        debugMessages: [msg],
        event,
        error: makeError('invalid-argument', msg),
      };
    }

    // Issue #307 — time the simulate call for RequestEvent.evalMs.
    const evalAt = this.runtime.clock.now();
    const evalStart = performance.now();
    const simResult = this.runtime.runSimulate([testCase], bypassRules);
    const evalMs = performance.now() - evalStart;

    if (!simResult.success) {
      const event = this.runtime.eventLog.append({
        type: 'single', method, path, auth: auth ? { uid: auth.uid } : null,
        data: resolvedData, allowed: false, priorDocs: snapshot,
        debugMessages: [`Simulation error: ${simResult.error.message}`],
      });
      this.runtime.emitRequest({
        at: evalAt, evalMs, method, path, auth, result: 'deny',
        rulesDisposition: { kind: 'not-evaluated', reason: 'runtime-error' },
        debugMessages: [`Simulation error: ${simResult.error.message}`],
        ...(requestPayload ?? {}),
        requestTime: requestTimeIso,
        writeMode,
        resourceBefore: { data: snapshot[path] ?? null, exists: (snapshot[path] ?? null) !== null },
        origin: 'user',
        ...(detail ? { detail } : {}),
      });
      // Item 6: a simulator-internal failure isn't a rules denial — map
      // it to invalid-argument so callers can distinguish "the rule
      // text or test case is wrong" from "the rule denied your write".
      return {
        allowed: false,
        debugMessages: [simResult.error.message],
        event,
        error: makeError('invalid-argument', simResult.error.message),
      };
    }

    const result = simResult.data.results[0];
    const rulesEvidence = this.runtime.captureEvidence(result);
    if (result.state === 'UNSUPPORTED') {
      this.runtime.emitRequest({
        at: evalAt, evalMs, method, path, auth, result: 'unsupported',
        rulesEvidence,
        debugMessages: renderLegacyDebugMessages(result),
        ...(requestPayload ?? {}),
        requestTime: requestTimeIso,
        writeMode,
        resourceBefore: { data: snapshot[path] ?? null, exists: (snapshot[path] ?? null) !== null },
        origin: 'user',
        ...(detail ? { detail } : {}),
      });
      throw new SimulatorUnsupportedError(
        unsupportedMessage(method, path, renderLegacyDebugMessages(result)),
        method, path, renderLegacyDebugMessages(result),
      );
    }
    // The simulation returns PASSED if the outcome matches the expectation.
    // Since we always set expectation to ALLOW, PASSED = allowed, FAILED = denied.
    let isAllowed = result.state === 'PASSED';
    let writeError: FirestoreSimError | null = null;

    if (isAllowed) {
      // Item 6: rules said yes; the keyspace may still say no (create-
      // already-exists, update/delete-missing). applyWrite returns the
      // structural error if so. Demote `allowed` and surface the code
      // — matches prod, which evaluates rules then preconditions and
      // returns the precondition error when it loses.
      writeError = this.applyWrite(method, path, resolvedData, merge);
      if (writeError) isAllowed = false;
    }

    const event = this.runtime.eventLog.append({
      type: 'single', method, path, auth: auth ? { uid: auth.uid } : null,
      data: resolvedData, allowed: isAllowed, priorDocs: isAllowed ? snapshot : undefined,
      debugMessages: renderLegacyDebugMessages(result),
    });

    const out: OperationResult = {
      allowed: isAllowed,
      debugMessages: renderLegacyDebugMessages(result),
      event,
    };
    if (isAllowed === false) {
      // Structural error wins over a synthesized permission-denied —
      // it's the more specific signal. The structural-error branch
      // skips eval context (already-exists / not-found don't depend on
      // auth or resource shape).
      let hasStructuralErr = false;
      const isWriteErrPresent = writeError !== undefined;
      if (isWriteErrPresent) {
        const isWriteErrNotNull = writeError !== null;
        if (isWriteErrNotNull) {
          hasStructuralErr = true;
        }
      }
      if (hasStructuralErr) {
        out.error = writeError!;
      } else {
        let priorDoc: Record<string, unknown> | null = null;
        const snapDoc = snapshot[path];
        const isSnapDocDefined = snapDoc !== undefined;
        if (isSnapDocDefined) {
          priorDoc = snapDoc!;
        }
        let evalMethod: 'create' | 'update' | 'delete' | 'get' | 'list' = method as any;
        const isSet = method === 'set';
        if (isSet) {
          const hasPriorDoc = priorDoc !== null;
          if (hasPriorDoc) {
            evalMethod = 'update';
          } else {
            evalMethod = 'create';
          }
        }
        const evalRule = projectEvaluatedRule(result);
        const isPriorDocNotNull = priorDoc !== null;
        const errExtras: {
          request: {
            method: 'create' | 'update' | 'delete' | 'get' | 'list';
            path: string;
            auth: any;
            resourceData?: Record<string, unknown>;
            updateMask?: string[][];
          };
          resource: { data: Record<string, unknown> | null; exists: boolean };
          rule?: any;
        } = {
          request: {
            method: evalMethod,
            path,
            auth,
          },
          resource: { data: priorDoc, exists: isPriorDocNotNull },
        };
        const hasData = data !== undefined;
        if (hasData) {
          Object.assign(errExtras.request, payload);
        }
        const hasRule = evalRule !== undefined;
        if (hasRule) {
          errExtras.rule = evalRule;
        }
        out.error = makeError(
          'permission-denied',
          `${method} ${path} denied by rules`,
          errExtras as any,
        );
        this.runtime.emitDenial(out.error);
      }
    }
    // Fan out to matching snapshot listeners before the request and write
    // events reach their subscribers, so a write issued from a subscriber
    // enqueues its deliveries behind this one. Only a committed write has
    // anything to fan out; denials and structural errors leave state
    // unchanged. TriggerScope.run saves/restores (not clear-on-finally)
    // because a listener callback may itself call execute().
    if (isAllowed) {
      const priorForPending = snapshot[path] ?? null;
      const storedAfterWrite = this.runtime.state.get(path);
      recordPendingServerTimestamps(
        storedAfterWrite,
        capturePendingServerTimestamps(operation, priorForPending),
      );
      this.runtime.notify(method, [path], operation.auth, operation.bypassRules);
    }
    // Issue #307 — emit the request event; listener-origin events spawned by
    // the fan-out above run off-stack, after it. resourceAfter is the post-write
    // state when the write committed; for denials/structural-errors it's
    // the unchanged prior (matches what callers see on rollback).
    const priorDoc = snapshot[path] ?? null;
    const finalDoc = isAllowed ? this.runtime.state.get(path) : priorDoc;
    this.runtime.emitRequest({
      at: evalAt, evalMs, method, path, auth,
      result: isAllowed ? 'allow' : 'deny',
      debugMessages: renderLegacyDebugMessages(result),
      evaluatedRule: projectEvaluatedRule(result),
      rulesEvidence,
      ...(requestPayload ?? {}),
      requestTime: requestTimeIso,
      writeMode,
      resourceBefore: { data: priorDoc, exists: priorDoc !== null },
      ...(method !== 'delete'
        ? { resourceAfter: { data: finalDoc, exists: finalDoc !== null } }
        : { resourceAfter: { data: null, exists: false } }),
      origin: 'user',
      ...(detail ? { detail } : {}),
    });

    // Issue #307 — emit a committed-write event for the post-apply state.
    // Only fires on successful commit; rule denials and structural errors
    // surface as the request-deny RequestEvent above. `method` is already
    // narrowed to write verbs by this point (reads return earlier).
    if (isAllowed) {
      // Sentinels extracted from the PRE-resolution `data` (in scope from
      // the operation destructure); needed for replay so the engine can
      // re-issue the same FieldValue.* markers without consulting the
      // resolved values.
      const sentinels = payload ? walkForSentinels(payload.resourceData) : undefined;
      // Auto-id signal: createWithAutoId sets operation.autoId=true.
      // The last path segment IS the minted id; capture it so replay
      // mints a fresh one.
      const mintedAutoId = autoId && method === 'create' ? path.split('/').pop() : undefined;
      this.runtime.emitWrite({
        method: method as 'create' | 'update' | 'set' | 'delete',
        path,
        auth,
        ...(method !== 'delete' && payload ? { data: payload.resourceData, ...(payload.updateMask ? { updateMask: payload.updateMask } : {}) } : {}),
        merge,
        priorState: priorDoc,
        nextState: method === 'delete' ? null : finalDoc,
        ...(sentinels && sentinels.length > 0 ? { sentinels } : {}),
        ...(mintedAutoId ? { autoId: mintedAutoId } : {}),
        requestTime: serverTime,
        ...(detail ? { detail } : {}),
      });
    }

    return out;
  }
  createWithAutoId(
    collection: string,
    data: DocumentData,
    auth: Operation['auth'],
    bypassRules?: boolean,
  ): { path: string; result: OperationResult } {
    const trimmed = collection.endsWith('/') ? collection.slice(0, -1) : collection;
    const id = generateAutoId();
    const path = `${trimmed}/${id}`;
    // Signal that this create came via auto-id minting so emitWrite
    // populates WriteSandboxEvent.autoId. The replay engine reads this
    // to know the path's last segment should alias to a fresh mint on
    // replay rather than reuse the original ID.
    const result = this.execute({ method: 'create', path, auth, data, autoId: true, bypassRules });
    return { path, result };
  }
  batch(
    operations: BatchOperationInput[],
    auth: Operation['auth'],
    bypassRules?: boolean,
  ): BatchResult {
    return this.batches.batch(operations, auth, bypassRules);
  }

  transaction<R>(
    fn: (tx: Transaction) => Promise<R>,
    options: TransactionOptions,
  ): Promise<TransactionResult<R>>;
  transaction<R>(
    fn: (tx: Transaction) => R,
    options: TransactionOptions,
  ): TransactionResult<R>;
  transaction<R>(
    fn: (tx: Transaction) => R | Promise<R>,
    options: TransactionOptions,
  ): TransactionResult<R> | Promise<TransactionResult<R>> {
    return this.transactions.transaction(
      fn as (tx: Transaction) => R,
      options,
    ) as TransactionResult<R> | Promise<TransactionResult<R>>;
  }
}
