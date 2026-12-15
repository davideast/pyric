import {
  queryConstraintArmsForProof,
  queryExecutionDiagnostic,
  type QueryExecutionSpec,
} from './query-execution.js';
import type {
  EvaluatedRuleInfo,
  FirestoreRules,
  ListBlockStep,
  MatchBlock,
  SimulateFirestoreRulesHandler,
  TestCase,
} from '@pyric/rules/internal/firestore-runtime';
import type { QueryProofDiagnostic } from '../../sandbox/types/query-proof.js';
import {
  attachOrBudgetStep,
  getListBlockSteps,
  getOrBudgetSteps,
  projectEvaluatedRule,
  renderLegacyDebugMessages,
  setListBlockSteps,
  Timestamp,
  topLevelMatches,
} from '@pyric/rules/internal/firestore-runtime';
import { proveCollectionGroupRules } from './collection-group-rule-proof.js';
import type { FirestoreEventBus } from './event-bus.js';
import { makeError, type FirestoreSimError, type QueryDenialDescriptor } from './errors.js';
import {
  buildQueryRepro,
  proveListQuery,
  renderQueryRemediation,
  renderQueryRepro,
  type ListProofVerdict,
  type QueryConstraints,
} from './list-query-proof.js';
import type { DocStore } from './local-state.js';
import { buildRequestEvent, type EmitRequestInput } from './request-events.js';
import { listQueryFromStructured } from './reads.js';
import {
  isoFromTimestamp,
  SimulatorUnsupportedError,
  unsupportedMessage,
} from './rules-evaluation.js';
import type { RulesState } from './rules-state.js';
import { buildRulesTestCase } from './rules-test-case.js';
import type { TriggerInfo } from './trigger-scope.js';
import type { Operation } from './writes.js';
import { SandboxClock } from '../../sandbox/clock.js';

export interface RulesListAuthorizerHost {
  readonly state: DocStore;
  readonly databaseId?: string;
}

export interface ListAuthorizationRequest {
  /** A collection-group query, with `path` holding the collection id. It is
   *  authorized only from rules that govern every collection with that id,
   *  never from the stored rows. */
  collectionGroup?: boolean;
  path: string;
  auth: Operation['auth'];
  constraints: QueryConstraints;
  origin: 'listener' | 'user';
  bypassRules?: boolean;
  activityQuery?: unknown;
  /** Attached to allow-path request detail when execution will reject a missing index. */
  missingIndex?: boolean;
  execution?: QueryExecutionSpec;
  triggeredBy?: TriggerInfo;
  /** Preserve the established request.time → event.at capture order. */
  timing?: { requestTime?: Timestamp; at: number };
}

export type ListAuthorizationResult =
  | { allowed: true }
  | { allowed: false; error: FirestoreSimError };

export type ListAuthorizationDeferredResult =
  | { allowed: true; emitAllow: (returnedCount?: number) => void }
  | { allowed: false; error: FirestoreSimError };

/**
 * Owns the shared list-rule proof, residual simulation, and request-event
 * policy used by listener and one-shot query reads.
 */
export class RulesListAuthorizer {
  constructor(
    private readonly events: FirestoreEventBus,
    private readonly rules: RulesState,
    private readonly simulator: SimulateFirestoreRulesHandler,
    private readonly host: RulesListAuthorizerHost,
    /** The sandbox's clock, read for every server-set time this produces.
     *  Defaults to a private wall clock for a standalone construction. */
    private readonly clock: SandboxClock = new SandboxClock(),
  ) {}

  authorize(request: ListAuthorizationRequest): ListAuthorizationResult {
    const outcome = this.authorizeQuery(request);
    if (!outcome.allowed) return outcome;
    outcome.emitAllow();
    return { allowed: true };
  }

  /**
   * Evaluate query authorization without emitting the `allow` request event yet,
   * so callers can compute the returned document count before emitting. Denials
   * and unsupported outcomes still emit immediately without a doc count.
   */
  authorizeQuery(request: ListAuthorizationRequest): ListAuthorizationDeferredResult {
    const { path, auth, constraints, origin, triggeredBy } = request;
    const requestQuery = listQueryFromStructured(constraints);
    const requestDetail = {
      ...(request.bypassRules ? { admin: true } : {}),
      ...(requestQuery ? { query: requestQuery } : {}),
      ...(request.activityQuery !== undefined ? { activityQuery: request.activityQuery } : {}),
    };
    const detail = Object.keys(requestDetail).length > 0 ? requestDetail : undefined;
    const allowDetail = request.missingIndex ? { ...requestDetail, failure: 'missing-index' as const } : detail;
    const requestTime = request.timing?.requestTime ?? (
      request.bypassRules ? undefined : Timestamp.fromMillis(this.clock.now())
    );
    const requestTimeIso = requestTime ? isoFromTimestamp(requestTime) : undefined;
    const evalAt = request.timing?.at ?? this.clock.now();

    if (request.bypassRules) {
      return {
        allowed: true,
        emitAllow: (returnedCount?: number) => {
          this.emitRequest({
            at: evalAt,
            evalMs: 0,
            method: 'list',
            path,
            auth,
            result: 'allow',
            debugMessages: [origin === 'listener'
              ? 'admin lens — rules bypassed'
              : 'admin lens — rules bypassed (Studio Gap #2)'],
            origin,
            ...(allowDetail ? { detail: allowDetail } : {}),
            ...(triggeredBy ? { triggeredBy } : {}),
            ...(returnedCount !== undefined ? { returnedCount } : {}),
          });
        },
      };
    }

    const database = this.host.databaseId ?? '(default)';
    const deployedAst = this.rules.ast();
    const evaluationAst = request.collectionGroup
      ? proveCollectionGroupRules(deployedAst, path, database)
      : deployedAst;
    if (request.collectionGroup && !evaluationAst) {
      const message =
        `list ${path} denied: no rule governs every '${path}' collection. A collection-group ` +
        `query needs a list or read rule at match /{path=**}/${path}/{id} or match /{document=**} ` +
        'whose condition reads no path binding';
      this.emitRequest({
        at: evalAt,
        evalMs: 0,
        method: 'list',
        path,
        auth,
        result: 'deny',
        debugMessages: [message],
        ...(requestTimeIso !== undefined ? { requestTime: requestTimeIso } : {}),
        origin,
        ...(detail ? { detail } : {}),
        ...(triggeredBy ? { triggeredBy } : {}),
      });
      const error = makeError('permission-denied', message, {
        request: { method: 'list', path, auth },
        query: toDenialQueryDescriptor(constraints),
      });
      this.emitUserDenial(origin, error);
      return { allowed: false, error };
    }

    const placeholderPath = `${path}/__listPlaceholder__`;
    const constraintArms = request.execution
      ? queryConstraintArmsForProof(request.execution)
      : [constraints];
    const evalStart = performance.now();
    const getDoc = (documentPath: string) => this.host.state.get(documentPath);

    let lastRulesEvidence: EmitRequestInput['rulesEvidence'];
    let lastDebugMessages: string[] = [];
    let lastEvaluatedRule: EvaluatedRuleInfo | undefined;

    for (const armConstraints of constraintArms) {
      const proof = proveListQuery(
        evaluationAst,
        placeholderPath,
        auth,
        armConstraints,
        this.rules.source,
        database,
      );
      if (proof.kind === 'unprovable') {
        return this.denyQuery(
          { ...request, constraints: armConstraints },
          proof,
          evalAt,
          performance.now() - evalStart,
          detail,
          undefined,
          requestTimeIso,
        );
      }

      // The residual runs on the proof's projected AST (or the collection-group
      // projection) directly. Rule locations in that AST are the deployed
      // source's, so the deployed source map resolves them to authored ones.
      const residualAst = proof.kind === 'provable' ? proof.evaluationAst : evaluationAst;
      if (evaluationAst && residualAst && residualAst !== evaluationAst) {
        preserveBlockAndConditionBudgets(evaluationAst, residualAst);
      }

      const testCase = buildRulesTestCase(
        this.host.state,
        { method: 'list', path: placeholderPath, auth },
        requestTime!,
      );
      this.applyProof(testCase, proof, armConstraints);
      const simulation = residualAst
        ? this.simulator.simulateParsed(residualAst, this.rules.source, [testCase], {
          getDoc,
          database,
          sourceMap: this.rules.sourceMap(),
          skipQueryProof: true,
        })
        : this.simulator.simulate(this.rules.source, [testCase], { getDoc, database });
      const evalMs = performance.now() - evalStart;
      if (!simulation.success) {
        this.emitRequest({
          at: evalAt,
          evalMs,
          method: 'list',
          path,
          auth,
          result: 'deny',
          debugMessages: [`Simulation error: ${simulation.error.message}`],
          ...(requestTimeIso !== undefined ? { requestTime: requestTimeIso } : {}),
          origin,
          ...(detail ? { detail } : {}),
          ...(triggeredBy ? { triggeredBy } : {}),
        });
        return {
          allowed: false,
          error: makeError('permission-denied', `list ${path} simulator error`, {
            request: { method: 'list', path, auth },
          }),
        };
      }

      const result = simulation.data.results[0]!;
      const rulesEvidence = this.rules.captureEvidence(result, 'query-residual');
      const debugMessages = renderLegacyDebugMessages(result);
      if (result.state === 'UNSUPPORTED') {
        this.emitRequest({
          at: evalAt,
          evalMs,
          method: 'list',
          path,
          auth,
          result: 'unsupported',
          rulesEvidence,
          debugMessages,
          ...(requestTimeIso !== undefined ? { requestTime: requestTimeIso } : {}),
          origin,
          ...(detail ? { detail } : {}),
          ...(triggeredBy ? { triggeredBy } : {}),
        });
        throw new SimulatorUnsupportedError(
          unsupportedMessage('list', path, debugMessages),
          'list',
          path,
          debugMessages,
        );
      }

      if (result.state !== 'PASSED') {
        return this.denyQuery(
          { ...request, constraints: armConstraints },
          proof,
          evalAt,
          evalMs,
          detail,
          { reasons: debugMessages, rule: projectEvaluatedRule(result), evidence: rulesEvidence },
          requestTimeIso,
        );
      }

      lastRulesEvidence = rulesEvidence;
      lastDebugMessages = debugMessages;
      lastEvaluatedRule = projectEvaluatedRule(result);
    }

    const evalMs = performance.now() - evalStart;
    return {
      allowed: true,
      emitAllow: (returnedCount?: number) => {
        this.emitRequest({
          at: evalAt,
          evalMs,
          method: 'list',
          path,
          auth,
          result: 'allow',
          debugMessages: lastDebugMessages,
          evaluatedRule: lastEvaluatedRule,
          rulesEvidence: lastRulesEvidence,
          ...(requestTimeIso !== undefined ? { requestTime: requestTimeIso } : {}),
          origin,
          ...(allowDetail ? { detail: allowDetail } : {}),
          ...(triggeredBy ? { triggeredBy } : {}),
          ...(returnedCount !== undefined ? { returnedCount } : {}),
        });
      },
    };
  }

  /** Combine local proof failures with actual residual evaluation, without
   * ever putting rejected rules back into the authorization AST. */
  private denyQuery(
    request: ListAuthorizationRequest,
    proof: ListProofVerdict,
    at: number,
    evalMs: number,
    detail: EmitRequestInput['detail'],
    residual: { reasons: string[]; rule?: EvaluatedRuleInfo; evidence?: EmitRequestInput['rulesEvidence'] } = { reasons: [] },
    requestTime?: string,
  ): ListAuthorizationDeferredResult {
    const { reasons: residualReasons, rule: evaluatedRule } = residual;
    const failures = proof.kind === 'no-rule' ? [] : proof.failures;
    const primary = failures.find(failure => failure.kind !== 'constraints-not-satisfied') ?? failures[0];
    const queryProof: QueryProofDiagnostic = {
      kind: primary?.kind ?? (proof.kind === 'no-rule' ? 'no-rule' : 'residual-denied'),
      failures,
      query: request.activityQuery ?? (request.execution ? queryExecutionDiagnostic(request.execution) : undefined),
    };
    const message = primary
      ? `list ${request.path} denied: Pyric found the query statically unprovable — ${primary.reason}`
      : `list ${request.path} denied by rules`;
    // The projected AST can have empty match blocks. Its no-allow summary
    // does not describe the deployed ruleset when proof rejected siblings.
    const reasons = primary
      ? [message, ...residualReasons.filter(reason => !reason.startsWith('No allow rules found'))]
      : residualReasons;
    const narrowingRemediation = primary ? renderQueryRemediation(primary.residual) : undefined;
    const reproInput = {
      path: request.path,
      auth: request.auth,
      constraints: request.constraints,
    };
    const repro = primary ? buildQueryRepro(reproInput) : undefined;
    const reproText = primary ? renderQueryRepro(reproInput) : undefined;
    const remediation = narrowingRemediation && reproText
      ? `${narrowingRemediation}\n\n${reproText}`
      : (narrowingRemediation ?? reproText);
    const error = makeError('permission-denied', message, {
      request: { method: 'list', path: request.path, auth: request.auth },
      query: toDenialQueryDescriptor(request.constraints),
      queryProof,
      ...(remediation ? { remediation } : {}),
      ...(repro ? { repro } : {}),
      ...(primary?.rule || evaluatedRule ? { rule: primary?.rule ?? evaluatedRule } : {}),
    });
    this.emitRequest({
      at, evalMs, method: 'list', path: request.path, auth: request.auth,
      result: 'deny', debugMessages: reasons, queryProof, rulesEvidence: this.rules.captureQueryEvidence(queryProof, residual.evidence),
      ...(requestTime !== undefined ? { requestTime } : {}),
      ...(evaluatedRule ? { evaluatedRule } : {}),
      origin: request.origin,
      ...(detail ? { detail } : {}),
      ...(request.triggeredBy ? { triggeredBy: request.triggeredBy } : {}),
    });
    this.emitUserDenial(request.origin, error);
    return { allowed: false, error };
  }

  private applyProof(
    testCase: TestCase,
    proof: Exclude<ListProofVerdict, { kind: 'unprovable' }>,
    constraints: QueryConstraints,
  ): void {
    if (proof.kind === 'provable') {
      testCase.resource = proof.syntheticResource;
    }
    if (constraints.limit != null || constraints.offset != null || constraints.orderBy != null) {
      testCase.query = {
        ...(constraints.limit != null ? { limit: constraints.limit } : {}),
        ...(constraints.offset != null ? { offset: constraints.offset } : {}),
        ...(constraints.orderBy != null ? { orderBy: constraints.orderBy } : {}),
      };
    }
  }

  private emitRequest(input: EmitRequestInput): void {
    if (!this.events.request.hasSubscribers) return;
    this.events.request.emit(buildRequestEvent(input));
  }

  private emitUserDenial(origin: ListAuthorizationRequest['origin'], error: FirestoreSimError): void {
    if (origin === 'user') this.events.denial.emit(error);
  }
}

function preserveBlockAndConditionBudgets(
  sourceAst: FirestoreRules,
  projectedAst: FirestoreRules,
): void {
  const walkPair = (srcBlock: MatchBlock, dstBlock: MatchBlock): void => {
    const srcSteps = getListBlockSteps(srcBlock);
    const dstSteps = getListBlockSteps(dstBlock);

    // Copy any OrBudgetSteps from srcBlock rules whose condition was rewritten by proveListQuery.
    let dstAllowIdx = 0;
    for (const srcRule of srcBlock.allows) {
      const dstRule = dstBlock.allows[dstAllowIdx];
      if (!dstRule) break;
      if (dstRule.loc === srcRule.loc && dstRule.operations === srcRule.operations) {
        const priorOrSteps = getOrBudgetSteps(srcRule.condition);
        if (
          priorOrSteps &&
          priorOrSteps.length > 0 &&
          dstRule.condition !== srcRule.condition &&
          !getOrBudgetSteps(dstRule.condition)
        ) {
          let wrapped = dstRule.condition;
          for (let i = priorOrSteps.length - 1; i >= 0; i--) {
            wrapped = attachOrBudgetStep(wrapped, priorOrSteps[i]!);
          }
          dstRule.condition = wrapped;
        }
        dstAllowIdx++;
      }
    }

    if (!dstSteps && srcSteps && srcSteps.some((step) => step.kind === 'budget')) {
      const mergedSteps: ListBlockStep[] = [];
      let retainedGrantIdx = 0;
      for (const step of srcSteps) {
        if (step.kind === 'budget') {
          mergedSteps.push(step);
          continue;
        }
        const retainedRule = dstBlock.allows[retainedGrantIdx];
        if (retainedRule) {
          mergedSteps.push({ kind: 'grant', rule: retainedRule, index: step.index });
          retainedGrantIdx++;
        }
      }
      setListBlockSteps(dstBlock, mergedSteps);
    }

    const childCount = Math.min(srcBlock.children.length, dstBlock.children.length);
    for (let i = 0; i < childCount; i++) {
      walkPair(srcBlock.children[i]!, dstBlock.children[i]!);
    }
  };

  const srcRoots = topLevelMatches(sourceAst.service);
  const dstRoots = topLevelMatches(projectedAst.service);
  const rootCount = Math.min(srcRoots.length, dstRoots.length);
  for (let i = 0; i < rootCount; i++) {
    walkPair(srcRoots[i]!, dstRoots[i]!);
  }
}

function toDenialQueryDescriptor(constraints: QueryConstraints): QueryDenialDescriptor {
  let orderBy: string | null | undefined;
  if (constraints.orderBy === null || constraints.orderBy === undefined) {
    orderBy = constraints.orderBy;
  } else if (typeof constraints.orderBy === 'string') {
    orderBy = constraints.orderBy;
  } else {
    const entries = Object.entries(constraints.orderBy);
    if (entries.length === 0) {
      orderBy = null;
    } else {
      orderBy = entries
        .map(([field, dir]) => (dir === 'DESC' ? `${field} DESC` : field))
        .join(', ');
    }
  }
  const descriptor: { -readonly [K in keyof QueryDenialDescriptor]: QueryDenialDescriptor[K] } = {};
  if (constraints.where !== undefined) descriptor.where = constraints.where;
  if (constraints.limit !== undefined) descriptor.limit = constraints.limit;
  if (constraints.offset !== undefined) descriptor.offset = constraints.offset;
  if (orderBy !== undefined) descriptor.orderBy = orderBy;
  return descriptor;
}
