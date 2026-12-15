/**
 * RulesReadEngine — the rules-gated read machinery for the Firestore
 * sandbox engine (ADR-0009, PR B3).
 *
 * Owns user reads through {@link RulesOperationReader}, silent reads that
 * back snapshot listeners, and candidate gathering/execution for the
 * web-modular + admin-compat query surfaces. Shared list-rule authorization
 * lives in {@link RulesListAuthorizer}. This class implements
 * {@link ListenerDispatchHost} directly, replacing the facade closures
 * PR B2 injected into ListenerDispatch.
 *
 * Dependencies are the narrow slices these reads actually touch:
 *   - {@link RulesReadHost} — live DocStore access (`seed()` replaces the
 *     keyspace, so the getter must not capture a stale reference).
 *   - {@link RulesState} — deployed source + RULES-B11 parsed-AST cache
 *     for the query-proof gate.
 *   - the simulator, {@link TriggerScope} (listener-origin RequestEvents
 *     carry `triggeredBy`), and {@link FirestoreEventBus}; document-read
 *     payloads stay here while list-read payloads live in the authorizer.
 */
import type { DocStore, DocumentData } from './local-state.js';
import type {
  SimulateFirestoreRulesHandler,
} from '@pyric/rules/internal/firestore-runtime';
import { renderLegacyDebugMessages, projectEvaluatedRule, Timestamp } from '@pyric/rules/internal/firestore-runtime';
import { makeError, type FirestoreSimError } from './errors.js';
import { FirestoreCompatError } from './firestore-compat-error.js';
import type { OperationResult, ReadOperation } from './writes.js';
import type { ListenerAuth, QueryConstraintInput } from './snapshot-listeners.js';
import type { ListenerDispatchHost } from './listener-dispatch.js';
import { buildRequestEvent, type EmitRequestInput } from './request-events.js';
import type { FirestoreEventBus } from './event-bus.js';
import type { TriggerScope } from './trigger-scope.js';
import type { RulesState } from './rules-state.js';
import {
  isoFromTimestamp,
  SimulatorUnsupportedError,
  unsupportedMessage,
} from './rules-evaluation.js';
import { buildRulesTestCase } from './rules-test-case.js';
import { simulateDeployedRules } from './rules-simulator.js';
import { EventLog } from './event-log.js';
import { RulesOperationReader } from './rules-operation-reader.js';
import { RulesListAuthorizer } from './rules-list-authorizer.js';
import {
  executeQuery,
  gatherQueryRows,
  captureQueryExecutionSpec,
  captureQueryScope,
  queryConstraintsForProof,
  type QueryScope,
  type RunQueryRequest,
  type RunQueryResult,
} from './query-execution.js';
import { SandboxClock } from '../../sandbox/clock.js';
import type { IndexesConfig } from '../../indexes/types.js';
import { checkExecutionIndex, filterRowsForAggregateFields } from './index-enforcement.js';

/**
 * The engine capability read paths need from the facade. `state` is a live
 * getter because `seed()` swaps the whole keyspace object.
 */
export interface RulesReadHost {
  readonly state: DocStore;
  readonly databaseId?: string;
  readonly indexes?: IndexesConfig | null;
}

export class RulesReadEngine implements ListenerDispatchHost {
  private readonly operationReader: RulesOperationReader;
  private readonly listAuthorizer: RulesListAuthorizer;

  constructor(
    private readonly events: FirestoreEventBus,
    private readonly triggerScope: TriggerScope,
    private readonly rules: RulesState,
    private readonly simulator: SimulateFirestoreRulesHandler,
    private readonly host: RulesReadHost,
    eventLog: EventLog,
    /** The sandbox's clock, read for every server-set time this produces.
     *  Defaults to a private wall clock for a standalone construction. */
    private readonly clock: SandboxClock = new SandboxClock(),
  ) {
    this.operationReader = new RulesOperationReader(
      events,
      rules,
      simulator,
      host,
      eventLog,
      clock,
    );
    this.listAuthorizer = new RulesListAuthorizer(events, rules, simulator, host, clock);
  }

  private get state(): DocStore {
    return this.host.state;
  }

  /** Same lazy-allocation contract as the facade's emitRequest. */
  private emitRequest(input: EmitRequestInput): void {
    if (!this.events.request.hasSubscribers) return;
    this.events.request.emit(buildRequestEvent(input));
  }

  execute(operation: ReadOperation): OperationResult {
    return this.operationReader.execute(operation);
  }
  /**
   * Run a `get` through the rules without touching the event log.
   * Returns the read shape used by listener-snapshot construction.
   *
   * Throws `SimulatorUnsupportedError` on UNSUPPORTED — same loud
   * surface as `execute`; the caller is then responsible for
   * propagating it. Listener-init paths catch nothing: an unsupported
   * rule is a sandbox limitation worth surfacing to the agent
   * verbatim, not silently rerouting through `errorCallback`.
   */
  silentReadDoc(
    path: string,
    auth: ListenerAuth,
    bypassRules = false,
  ): { allowed: true; data: DocumentData | null } | { allowed: false; error: FirestoreSimError } {
    if (bypassRules) {
      const data = this.state.get(path);
      this.emitRequest({
        at: this.clock.now(),
        evalMs: 0,
        method: 'get',
        path,
        auth,
        result: 'allow',
        debugMessages: ['admin lens — rules bypassed'],
        origin: 'listener',
        resourceBefore: { data, exists: data !== null },
        detail: { admin: true },
        ...(this.triggerScope.current() ? { triggeredBy: this.triggerScope.current() } : {}),
      });
      return { allowed: true, data };
    }
    const readServerTime = Timestamp.fromMillis(this.clock.now());
    const requestTime = isoFromTimestamp(readServerTime);
    const testCase = buildRulesTestCase(this.state, { method: 'get', path, auth }, readServerTime);
    // Time the simulate call for listener-origin RequestEvents.
    const evalAt = this.clock.now();
    const evalStart = performance.now();
    const simResult = simulateDeployedRules(this.rules, this.simulator, [testCase], {
      getDoc: (path) => this.state.get(path),
      database: this.host.databaseId ?? '(default)',
    });
    const evalMs = performance.now() - evalStart;
    if (!simResult.success) {
      this.emitRequest({
        at: evalAt, evalMs, method: 'get', path, auth, result: 'deny',
        debugMessages: [`Simulation error: ${simResult.error.message}`],
        requestTime,
        origin: 'listener',
        ...(this.triggerScope.current() ? { triggeredBy: this.triggerScope.current() } : {}),
      });
      return {
        allowed: false,
        error: makeError('permission-denied', `get ${path} simulator error`, {
          request: { method: 'get', path, auth },
        }),
      };
    }
    const result = simResult.data.results[0]!;
    const rulesEvidence = this.rules.captureEvidence(result);
    if (result.state === 'UNSUPPORTED') {
      this.emitRequest({
        at: evalAt, evalMs, method: 'get', path, auth, result: 'unsupported',
        rulesEvidence, debugMessages: renderLegacyDebugMessages(result), requestTime, origin: 'listener',
        ...(this.triggerScope.current() ? { triggeredBy: this.triggerScope.current() } : {}),
      });
      throw new SimulatorUnsupportedError(
        unsupportedMessage('get', path, renderLegacyDebugMessages(result)),
        'get', path, renderLegacyDebugMessages(result),
      );
    }
    const isAllowed = result.state === 'PASSED';
    const data = this.state.get(path);
    const evalRule = projectEvaluatedRule(result);
    let resultStr: 'allow' | 'deny' = 'deny';
    if (isAllowed) {
      resultStr = 'allow';
    }
    const isDataNotNull = data !== null;
    const reqEvent: {
      at: number;
      evalMs: number;
      method: 'get';
      path: string;
      auth: ListenerAuth;
      result: 'allow' | 'deny';
      debugMessages: string[];
      evaluatedRule?: unknown;
      rulesEvidence: import('../../sandbox/types/rules-evidence.js').RulesEvidence;
      requestTime: string;
      origin: 'listener';
      resourceBefore: { data: Record<string, unknown> | null; exists: boolean };
      triggeredBy?: unknown;
    } = {
      at: evalAt,
      evalMs,
      method: 'get',
      path,
      auth,
      result: resultStr,
      debugMessages: renderLegacyDebugMessages(result),
      evaluatedRule: evalRule,
      rulesEvidence,
      requestTime,
      origin: 'listener',
      resourceBefore: { data, exists: isDataNotNull },
    };
    const currentTrigger = this.triggerScope.current();
    const hasTrigger = currentTrigger !== undefined;
    if (hasTrigger) {
      reqEvent.triggeredBy = currentTrigger;
    }
    this.emitRequest(reqEvent as any);
    if (isAllowed === false) {
      const errExtras: {
        request: { method: 'get'; path: string; auth: ListenerAuth };
        resource: { data: Record<string, unknown> | null; exists: boolean };
        rule?: unknown;
      } = {
        request: { method: 'get', path, auth },
        resource: { data, exists: isDataNotNull },
      };
      const hasRule = evalRule !== undefined;
      if (hasRule) {
        errExtras.rule = evalRule;
      }
      return {
        allowed: false,
        error: makeError('permission-denied', `get ${path} denied by rules`, errExtras as any),
      };
    }
    return { allowed: true, data };
  }

  /**
   * Query variant of {@link silentReadDoc}, for a collection or a
   * collection group. Gathers candidates and proves the `list` rule the same
   * way {@link runQuery} does, so a listener and a one-shot read of one query
   * agree on authorization and membership. Phantom parents are dropped;
   * agent-visible snapshots only contain real docs.
   *
   * **RULES-B11 — query-proof enforcement ("rules are not filters").**
   * Production never filters a query down to the readable subset: the
   * `list` rule is proven against the query's constraints, and an
   * unprovable query is DENIED whole (firebase.google.com/docs/firestore/
   * security/rules-query). The gate here:
   *   1. `proveListQuery` decides PROVABLE / UNPROVABLE from the matched
   *      `list`/`read` rule conditions + the structured `where`
   *      constraints derived from the captured execution plan.
   *   2. UNPROVABLE → one deny request event + `permission-denied` for
   *      the WHOLE query — no silent truncation.
   *   3. PROVABLE → the ordinary simulate() run evaluates the residual
   *      (auth / time / request.query) condition; doc-data conjuncts the
   *      query pins are evaluated against the synthetic representative
   *      resource (see `list-query-proof.ts`).
   * Per-doc `get` rules do NOT filter query results — prod queries are
   * governed by the `list` rule alone (the old per-doc filter loop was
   * the rules-as-filters divergence this replaces). UNSUPPORTED still
   * bubbles through unchanged.
   */
  silentReadCollection(
    scope: QueryScope,
    auth: ListenerAuth,
    constraints?: QueryConstraintInput,
    bypassRules = false,
  ): { allowed: true; docs: { path: string; data: DocumentData }[] } | { allowed: false; error: FirestoreSimError } {
    if (typeof constraints === 'function') {
      return {
        allowed: false,
        error: makeError(
          'invalid-argument',
          'Callable query constraints are no longer executable; pass an immutable QueryConstraintPlan.',
        ),
      };
    }
    let execution: ReturnType<typeof captureQueryExecutionSpec> | undefined;
    let captured: QueryScope;
    try {
      execution = constraints
        ? captureQueryExecutionSpec(constraints.execution)
        : undefined;
      captured = captureQueryScope(scope);
    } catch (error) {
      const simError = (error as { simError?: FirestoreSimError } | null)?.simError;
      if (simError !== undefined) {
        return { allowed: false, error: simError };
      }
      throw error;
    }
    const structured = execution
      ? queryConstraintsForProof(execution)
      : {};
    const timing = {
      requestTime: Timestamp.fromMillis(this.clock.now()),
      at: this.clock.now(),
    };
    const triggeredBy = this.triggerScope.current();
    const indexCheck = checkExecutionIndex(captured, execution, this.host.indexes !== undefined ? this.host.indexes : this.rules.indexes, this.host.databaseId);
    const authorization = this.listAuthorizer.authorizeQuery({
      path: captured.kind === 'collection' ? captured.path : captured.collectionId,
      collectionGroup: captured.kind === 'collection-group',
      auth,
      constraints: structured,
      bypassRules,
      ...(constraints?.activityQuery ? { activityQuery: constraints.activityQuery } : {}),
      ...(indexCheck.error !== undefined ? { missingIndex: true } : {}),
      execution,
      origin: 'listener',
      ...(triggeredBy ? { triggeredBy } : {}),
      timing,
    });
    if (!authorization.allowed) return authorization;
    const docs = gatherQueryRows(this.state, captured);
    try {
      const executed = execution ? executeQuery(docs, execution) : docs;
      if (indexCheck.error !== undefined) {
        authorization.emitAllow(0);
        return { allowed: false, error: indexCheck.error };
      }
      authorization.emitAllow(executed.length);
      indexCheck.warnIfAllowed?.();
      return { allowed: true, docs: executed };
    } catch (error) {
      authorization.emitAllow(0);
      const simError = error instanceof FirestoreCompatError
        ? error.simError
        : (error as { simError?: FirestoreSimError } | null)?.simError;
      if (simError !== undefined) {
        return { allowed: false, error: simError };
      }
      throw error;
    }
  }

  /**
   * Rule-enforced collection read — the query (`getDocs` / `Query.get` /
   * aggregate) read path for the web-modular + auth-scoped admin-compat
   * surfaces. **Unlike `listDocuments` this evaluates security
   * rules** (FS-B1 / RULES-B1): query reads must not be a silent total
   * bypass when single-doc reads (`DocumentReference.get`) are enforced.
   *
   * Semantics mirror the listener read path ({@link silentReadCollection}):
   *   1. RULES-B11 — prove the query against the matched `list` rule
   *      ("rules are not filters"): an unprovable query returns
   *      `{ allowed: false, error }` for the WHOLE query — the caller
   *      throws `permission-denied`. No silent truncation.
   *   2. Evaluate the `list` rule's residual condition once under `auth`
   *      (with the synthetic representative resource when the proof
   *      pinned doc-data fields). A denial (or simulator error) returns
   *      `{ allowed: false, error }`.
   *   3. On PASS every candidate is returned — production queries are
   *      governed by the `list` rule alone; per-doc `get` rules do not
   *      filter query results.
   *
   * The request is an immutable plan. This engine gathers collection or
   * collection-group candidates, proves the list rule, and executes the
   * filters/order/cursors/limit without exposing raw rows to the adapter.
   * Rules-enforced collection-group reads are authorized only by rules that
   * govern every collection with the queried id: `match /{path=**}/<id>/{doc}`
   * or `match /{document=**}`. bypassRules remains available to the explicit
   * admin lens.
   *
   * Emits `origin: 'user'` request events (one per `list`) so inspector
   * consumers see query reads the same way they see writes. UNSUPPORTED
   * rules still bubble as {@link SimulatorUnsupportedError}.
   */
  runQuery(request: RunQueryRequest): RunQueryResult {
    const scope = captureQueryScope(request.scope);
    const execution = captureQueryExecutionSpec(request.execution);
    const auth = request.auth;
    const bypassRules = request.bypassRules;
    const activityQuery = request.activityQuery;
    const aggregateFields = request.aggregateFields === undefined
      ? undefined
      : Object.freeze(Array.from(request.aggregateFields));
    const indexCheck = checkExecutionIndex(scope, execution, this.host.indexes !== undefined ? this.host.indexes : this.rules.indexes, this.host.databaseId, aggregateFields);
    const candidates = filterRowsForAggregateFields(gatherQueryRows(this.state, scope), aggregateFields);
    const listPath = scope.kind === 'collection' ? scope.path : scope.collectionId;
    const proof = queryConstraintsForProof(execution);
    const authorization = this.listAuthorizer.authorizeQuery({
      path: listPath,
      collectionGroup: scope.kind === 'collection-group',
      auth,
      constraints: proof,
      bypassRules,
      ...(activityQuery !== undefined ? { activityQuery } : {}),
      ...(indexCheck.error !== undefined ? { missingIndex: true } : {}),
      execution,
      origin: 'user',
    });
    if (!authorization.allowed) return authorization;
    let docs: ReturnType<typeof executeQuery>;
    try {
      docs = executeQuery(candidates, execution);
    } catch (error) {
      authorization.emitAllow(0);
      throw error;
    }
    if (indexCheck.error !== undefined) {
      authorization.emitAllow(0);
      return { allowed: false, error: indexCheck.error };
    }
    authorization.emitAllow(docs.length);
    indexCheck.warnIfAllowed?.();
    return { allowed: true, docs };
  }
}
