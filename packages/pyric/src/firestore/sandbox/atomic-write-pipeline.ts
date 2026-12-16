import type { BatchOperation, DocumentData } from './local-state.js';
import { assertServerWriteLimits, resolveValueTree, type ResolveMethod } from './value-resolver.js';
import { makeError, type FirestoreEvalRequest, type FirestoreSimError } from './errors.js';
import {
  renderLegacyDebugMessages,
  Timestamp,
  projectEvaluatedRule,
  type TestFirestoreRulesResult,
} from '@pyric/rules/internal/firestore-runtime';
import {
  isoFromTimestamp,
  SimulatorUnsupportedError,
  unsupportedMessage,
} from './rules-evaluation.js';
import type { Operation } from './writes.js';
import type { EventProvenance } from '../../sandbox/types/events.js';
import { writeModeForOperation, type EmitRequestInput } from './request-events.js';
import { walkForSentinels } from './sentinel-capture.js';
import {
  advancePendingServerTimestamps,
  recordPendingServerTimestamps,
  type PendingServerTimestampEntry,
} from './pending-server-timestamps.js';
import { publicWritePayload } from './update-fields.js';
import { applyMerge } from './field-merge.js';
import { WriteRuntime } from './write-runtime.js';
import {
  AtomicCollapseValidator,
  collapseNote,
  planCollapsedPaths,
  resolvePerOpWriteMethods,
  type AtomicRuleMethod,
  type CollapsedPathPlan,
} from './atomic-collapse.js';

export type { AtomicRuleMethod } from './atomic-collapse.js';
export type AtomicOrigin = 'batch' | 'transaction';

export interface AtomicWriteInput {
  method: BatchOperation['method'];
  ruleMethod: AtomicRuleMethod;
  path: string;
  data?: DocumentData;
  preData?: DocumentData;
  merge?: Operation['merge'];
}

export interface AtomicWriteContext {
  origin: AtomicOrigin;
  groupId: string;
  auth: Operation['auth'];
  bypassRules?: boolean;
  provenance?: EventProvenance;
  snapshot: Record<string, DocumentData | null>;
}

export interface AtomicPreparation {
  context: AtomicWriteContext;
  inputs: AtomicWriteInput[];
  resolvedOps: BatchOperation[];
  serverTime: Timestamp;
  pendingServerTimestamps: Map<string, readonly PendingServerTimestampEntry[]>;
}

export interface AtomicPreparationFailure {
  index: number;
  input: AtomicWriteInput;
  message: string;
  error: FirestoreSimError;
  request: EmitRequestInput;
}

interface AtomicWriteOutcome {
  path: string;
  method: AtomicRuleMethod;
  writeMethod: AtomicRuleMethod;
  allowed: boolean;
  debugMessages: string[];
  error?: FirestoreSimError;
  request: EmitRequestInput;
}

export interface AtomicDecision extends AtomicPreparation {
  outcomes: AtomicWriteOutcome[];
  allowed: boolean;
  structuralError: FirestoreSimError | null;
}

interface PathEvaluation {
  readonly evalAt: number;
  readonly evalMs: number;
  readonly simulation: TestFirestoreRulesResult;
}

/**
 * One owner for the atomic resolve → evaluate → apply → emit pipeline.
 * Batch and transaction executors adapt only their distinct inputs and results.
 */
export class AtomicWritePipeline {
  constructor(private readonly runtime: WriteRuntime) {}

  prepare(
    inputs: AtomicWriteInput[],
    context: AtomicWriteContext,
  ): AtomicPreparation | AtomicPreparationFailure {
    const serverTime = Timestamp.fromMillis(this.runtime.clock.now());
    const resolvedOps: BatchOperation[] = [];
    const projection = new Map<string, DocumentData | null>();
    const pendingServerTimestamps = new Map<string, readonly PendingServerTimestampEntry[]>();
    const collapseValidator = new AtomicCollapseValidator();
    for (const [index, input] of inputs.entries()) {
      try {
        assertServerWriteLimits(input.path, input.method, input.data, { merge: input.merge });
        collapseValidator.record(input.path, input.method);
        const hasEarlierWrite = projection.has(input.path);
        const priorForStep = hasEarlierWrite
          ? (projection.get(input.path) ?? null)
          : this.runtime.state.get(input.path);
        let data = input.data;
        let resolvedForPending: DocumentData | undefined;
        if (data !== undefined) {
          const { merge } = input;
          const hasMerge = merge !== undefined && merge !== false;
          data = resolveValueTree(data, {
            path: input.path,
            method: (input.method === 'update' && hasMerge ? 'set' : input.method) as ResolveMethod,
            prior: priorForStep,
            serverTime,
          });
          resolvedForPending = data;
          if (hasMerge) {
            const mergeFields = merge === true ? undefined : merge.mergeFields;
            data = applyMerge(priorForStep ?? {}, data, mergeFields);
          }
        }
        const nextPending = advancePendingServerTimestamps(
          pendingServerTimestamps.get(input.path) ?? [],
          { method: input.method, data: input.preData, merge: input.merge },
          priorForStep,
          resolvedForPending,
        );
        if (nextPending.length > 0) {
          pendingServerTimestamps.set(input.path, nextPending);
        } else {
          pendingServerTimestamps.delete(input.path);
        }
        const resolved = { method: input.method, path: input.path, data };
        resolvedOps.push(resolved);
        this.runtime.buildBatchProjection([resolved], projection);
        const projected = projection.get(input.path);
        if (projected) {
          assertServerWriteLimits(input.path, 'set', projected, { checkDocumentSize: true });
        }
      } catch (error) {
        const message = (error as Error).message;
        const wrapped = makeError('invalid-argument', message);
        const prior = context.snapshot[input.path] ?? null;
        const request = this.request(
          context,
          input,
          prior,
          this.runtime.clock.now(),
          0,
          'deny',
          [`Write preparation error: ${message}`],
          undefined,
          serverTime,
        );
        request.rulesDisposition = { kind: 'not-evaluated', reason: 'runtime-error' };
        return { index, input, message, error: wrapped, request };
      }
    }
    return { context, inputs, resolvedOps, serverTime, pendingServerTimestamps };
  }

  evaluateAndApply(
    prepared: AtomicPreparation,
    existingProjection?: Map<string, DocumentData | null>,
  ): AtomicDecision {
    const { context, resolvedOps, serverTime } = prepared;
    const projection = this.runtime.buildBatchProjection(resolvedOps, existingProjection);
    const plans = planCollapsedPaths(
      prepared.inputs,
      (path) => this.runtime.state.get(path) !== null,
    );
    const writeMethods = resolvePerOpWriteMethods(prepared.inputs, plans);
    const inputs = prepared.inputs.map((input) => {
      const ruleMethod = plans.get(input.path)!.ruleMethod;
      if (ruleMethod === input.ruleMethod) return input;
      return { ...input, ruleMethod };
    });

    // Rules authorize once per touched path against the net collapsed write
    // and shared final projection; results are projected back per op below so
    // `BatchResult.results` and history stay aligned with caller operations.
    const evalByPath = new Map<string, PathEvaluation>();
    const outcomes: AtomicWriteOutcome[] = [];
    const emittedDenialPaths = new Set<string>();
    let allowed = true;

    for (const [index, input] of inputs.entries()) {
      const plan = plans.get(input.path)!;
      const collapsed = plan.opCount > 1;
      const writeMethod = writeMethods[index]!;
      const prior = context.snapshot[input.path] ?? null;
      let pathEval = evalByPath.get(input.path);
      if (pathEval === undefined) {
        const testCase = this.runtime.buildTestCase({
          method: plan.ruleMethod,
          path: input.path,
          auth: context.auth,
        }, serverTime);
        // Atomic request.resource and getAfter both describe the final document.
        // Net deletes leave data undefined so request.resource stays absent.
        testCase.data = projection.get(input.path) ?? undefined;
        const evalAt = this.runtime.clock.now();
        const evalStart = performance.now();
        const simulation = this.runtime.runSimulate([testCase], context.bypassRules, projection);
        pathEval = { evalAt, evalMs: performance.now() - evalStart, simulation };
        evalByPath.set(input.path, pathEval);
      }
      const { evalAt, evalMs, simulation } = pathEval;

      if (!simulation.success) {
        const error = makeError('invalid-argument', simulation.error.message);
        const simFailedRequest = this.request(
          context,
          input,
          prior,
          evalAt,
          evalMs,
          'deny',
          [`Simulation error: ${simulation.error.message}`],
          plan,
          serverTime,
        );
        simFailedRequest.rulesDisposition = { kind: 'not-evaluated', reason: 'runtime-error' };
        outcomes.push({
          path: input.path,
          method: input.ruleMethod,
          writeMethod,
          allowed: false,
          debugMessages: [simulation.error.message],
          error,
          request: simFailedRequest,
        });
        allowed = false;
        continue;
      }

      const evaluated = simulation.data.results[0];
      const baseDebugMessages = renderLegacyDebugMessages(evaluated);
      const debugMessages = collapsed
        ? [...baseDebugMessages, collapseNote(plan)]
        : baseDebugMessages;
      if (evaluated.state === 'UNSUPPORTED') {
        const unsupportedRequest = this.request(
          context,
          input,
          prior,
          evalAt,
          evalMs,
          'unsupported',
          debugMessages,
          plan,
          serverTime,
        );
        unsupportedRequest.rulesEvidence = this.runtime.captureEvidence(evaluated);
        this.runtime.emitRequest(unsupportedRequest);
        throw new SimulatorUnsupportedError(
          unsupportedMessage(input.ruleMethod, input.path, debugMessages),
          input.ruleMethod,
          input.path,
          debugMessages,
        );
      }

      const isAllowed = evaluated.state === 'PASSED';
      const outcome: AtomicWriteOutcome = {
        path: input.path,
        method: input.ruleMethod,
        writeMethod,
        allowed: isAllowed,
        debugMessages,
        request: this.request(
          context,
          input,
          prior,
          evalAt,
          evalMs,
          isAllowed ? 'allow' : 'deny',
          debugMessages,
          plan,
          serverTime,
        ),
      };
      outcome.request.rulesEvidence = this.runtime.captureEvidence(evaluated);
      if (!isAllowed) {
        const evalRule = projectEvaluatedRule(evaluated);
        const errExtras: {
          request: FirestoreEvalRequest;
          resource: { data: DocumentData | null; exists: boolean };
          rule?: FirestoreSimError['rule'];
        } = {
          request: {
            method: input.ruleMethod,
            path: input.path,
            auth: context.auth,
          },
          resource: { data: prior, exists: prior !== null },
        };
        if (collapsed) {
          const projected = projection.get(input.path) ?? null;
          if (input.ruleMethod !== 'delete' && projected !== null) {
            Object.assign(errExtras.request, publicWritePayload({ method: 'set' }, projected));
          }
        } else if (this.includesRequestData(context, input)) {
          Object.assign(errExtras.request, publicWritePayload(input, input.preData));
        }
        if (evalRule !== undefined) {
          errExtras.rule = evalRule;
        }
        outcome.error = makeError(
          'permission-denied',
          `${input.ruleMethod} ${input.path} denied by rules`,
          errExtras,
        );
        if (!emittedDenialPaths.has(input.path)) {
          emittedDenialPaths.add(input.path);
          this.runtime.emitDenial(outcome.error);
        }
        allowed = false;
      }
      outcomes.push(outcome);
    }

    let structuralError: FirestoreSimError | null = null;
    if (allowed) {
      const applied = this.runtime.state.applyBatch(resolvedOps);
      if (!applied.success) {
        allowed = false;
        const first = applied.errors?.[0];
        if (first !== undefined) {
          const failed = resolvedOps[first.index];
          structuralError = makeError(
            failed?.method === 'create' ? 'already-exists' : 'not-found',
            first.error,
          );
          const outcome = outcomes[first.index];
          if (outcome !== undefined) {
            outcome.allowed = false;
            outcome.error = structuralError;
          }
        }
      }
    }

    return { ...prepared, inputs, outcomes, allowed, structuralError };
  }

  emitAndNotify(decision: AtomicDecision): void {
    const { context, inputs, outcomes, serverTime } = decision;
    // Schedule listener fan-out before the request and write events reach
    // their subscribers, so a write issued from a subscriber enqueues its
    // deliveries behind this call's.
    if (decision.allowed) {
      for (const [docPath, pendingEntries] of decision.pendingServerTimestamps) {
        recordPendingServerTimestamps(this.runtime.state.get(docPath), pendingEntries);
      }
      this.runtime.notify(context.origin, inputs.map((input) => input.path), context.auth, context.bypassRules);
    }
    const opCounts = new Map<string, number>();
    for (const input of inputs) {
      opCounts.set(input.path, (opCounts.get(input.path) ?? 0) + 1);
    }
    let emittedGroupWrite = false;
    for (const [index, outcome] of outcomes.entries()) {
      const input = inputs[index];
      const committed = decision.allowed && outcome.allowed;
      const prior = context.snapshot[input.path] ?? null;
      if (committed) {
        const finalData = this.runtime.state.get(input.path);
        outcome.request.resourceAfter = {
          data: finalData,
          exists: finalData !== null,
        };
      } else {
        outcome.request.resourceAfter = { data: prior, exists: prior !== null };
      }
      this.runtime.emitRequest(outcome.request);

      if (committed) {
        const payload = input.preData !== undefined ? publicWritePayload(input, input.preData) : undefined;
        const sentinels = payload ? walkForSentinels(payload.resourceData) : undefined;
        const isDelete = input.method === 'delete';
        const write: Parameters<WriteRuntime['emitWrite']>[0] = {
          method: outcome.writeMethod,
          path: input.path,
          auth: context.auth,
          priorState: prior,
          nextState: isDelete ? null : this.runtime.state.get(input.path),
          groupId: context.groupId,
          groupKind: context.origin,
          requestTime: serverTime,
          merge: input.merge,
        };
        if (!isDelete && payload !== undefined) {
          write.data = payload.resourceData;
          if (payload.updateMask !== undefined) write.updateMask = payload.updateMask;
        }
        if (sentinels !== undefined && sentinels.length > 0) write.sentinels = sentinels;
        const collapsed = (opCounts.get(input.path) ?? 0) > 1;
        if (context.bypassRules === true || collapsed) {
          const detail: { admin?: boolean } & Record<string, unknown> = {};
          if (context.bypassRules === true) detail.admin = true;
          if (collapsed) {
            detail.operationMethod = input.method;
            detail.collapsedRuleMethod = input.ruleMethod;
          }
          write.detail = detail;
        }
        if (context.provenance !== undefined) write.provenance = context.provenance;
        this.runtime.emitWrite(write);
        emittedGroupWrite = true;
      }
    }
    if (emittedGroupWrite) {
      this.runtime.emitWriteGroupEnd(context.groupId);
    }
  }

  private request(
    context: AtomicWriteContext,
    input: AtomicWriteInput,
    prior: DocumentData | null,
    at: number,
    evalMs: number,
    result: EmitRequestInput['result'],
    debugMessages: string[],
    plan: CollapsedPathPlan | undefined,
    serverTime: Timestamp,
  ): EmitRequestInput {
    const request: EmitRequestInput = {
      at,
      evalMs,
      method: input.ruleMethod,
      path: input.path,
      auth: context.auth,
      result,
      debugMessages,
      requestTime: isoFromTimestamp(serverTime),
      writeMode: writeModeForOperation(input.method, input.ruleMethod, input.merge),
      resourceBefore: { data: prior, exists: prior !== null },
      origin: context.origin,
      groupId: context.groupId,
    };
    if (this.includesRequestData(context, input)) {
      Object.assign(request, publicWritePayload(input, input.preData));
      const reqMerge = this.requestMerge(input);
      if (reqMerge !== undefined) request.merge = reqMerge;
    }
    const collapsed = plan !== undefined && plan.opCount > 1;
    if (context.bypassRules === true || collapsed) {
      const detail: { admin?: boolean } & Record<string, unknown> = {};
      if (context.bypassRules === true) detail.admin = true;
      if (collapsed) {
        detail.operationMethod = input.method;
        detail.collapsedRuleMethod = plan.ruleMethod;
      }
      request.detail = detail;
    }
    if (context.provenance !== undefined) request.provenance = context.provenance;
    return request;
  }

  private requestMerge(input: AtomicWriteInput): EmitRequestInput['merge'] {
    if (input.merge === true) return true;
    if (input.merge !== undefined && input.merge !== false) {
      return { mergeFields: [...input.merge.mergeFields] };
    }
    if (input.method === 'set') return false;
    return undefined;
  }

  private includesRequestData(
    context: AtomicWriteContext,
    input: AtomicWriteInput,
  ): input is AtomicWriteInput & { preData: DocumentData } {
    return input.preData !== undefined && (
      context.origin === 'batch' || input.method !== 'delete'
    );
  }
}
