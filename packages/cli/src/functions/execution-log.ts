/**
 * The record of runs `fire` caused, read back off the sandbox event stream.
 *
 * The runtime this package wraps had no execution log: the real dev runtime
 * only ever reports an execution to a log line and forgets it. A synthetic
 * call needs somewhere to read that history back from, and that somewhere is
 * the stream every other service already lands on, so `fire` emits one
 * `execution_finished` event per run and this module folds those events back
 * into the records a caller reads. There is no second copy to drift from it.
 */
import { listFunctionsExecutions, type FunctionsExecutionSnapshot } from 'pyric/functions/internal';
import type { LocalSandbox } from 'pyric/sandbox';
import { emitExecutionFinished, type FunctionExecutionOutcome } from './events.js';
import { redactActiveSecretString, redactActiveSecretValue } from './secret-redaction.js';

/** One run `fire` caused. */
export interface FunctionExecutionRecord {
  /** Stable id, assigned in the order runs finished. */
  id: string;
  /** The trigger export name `fire` ran. */
  trigger: string;
  /** The concrete path and params the synthetic event carried. */
  cause: { ref: string; params: Record<string, string> };
  /** Sandbox clock instant the run started, in epoch milliseconds. */
  startedAt: number;
  durationMs: number;
  status: 'fulfilled' | 'rejected' | 'timeout';
  /** What the handler returned, present only when `status` is `fulfilled`. */
  result?: unknown;
  /** The handler's thrown error, present only when `status` is `rejected`. */
  error?: string;
  /** Retry configuration metadata when emitted by a retriable trigger family. */
  retryConfig?: Record<string, number>;
  /** Owning codebase when executed in a multi-codebase or named-codebase project. */
  codebase?: string;
}

/**
 * The id the next run to finish will carry.
 *
 * Ids count the retained runs in the Functions execution log, so they stay the
 * one-based sequence a caller saw before the log became branchable and a restore
 * or branch fork renumbers with it rather than drifting past it.
 */
export function executionIdFor(sandbox: LocalSandbox): string {
  return String(listFunctionsExecutions(sandbox).length + 1);
}

/** Rebuild one caller-facing record with its one-based ordinal id. */
function toRecord(snapshot: FunctionsExecutionSnapshot, ordinal: number): FunctionExecutionRecord {
  const record: FunctionExecutionRecord = {
    id: String(ordinal),
    trigger: snapshot.trigger,
    cause: {
      ref: snapshot.ref,
      params: { ...snapshot.params },
    },
    startedAt: snapshot.startedAt,
    durationMs: snapshot.durationMs,
    status: snapshot.status,
  };
  if (record.status === 'fulfilled' && snapshot.result !== undefined) {
    record.result = structuredClone(snapshot.result);
  }
  if (record.status === 'rejected') {
    record.error = snapshot.error ?? 'Unknown error';
  }
  if (snapshot.retryConfig !== undefined) {
    record.retryConfig = { ...snapshot.retryConfig };
  }
  if (snapshot.codebase !== undefined && snapshot.codebase.length > 0) {
    record.codebase = snapshot.codebase;
  }
  return record;
}

/** Emit one finished run onto `sandbox` and return its folded execution record. */
export function recordFunctionExecution(
  sandbox: LocalSandbox,
  outcome: FunctionExecutionOutcome,
): FunctionExecutionRecord {
  const id = executionIdFor(sandbox);
  emitExecutionFinished(sandbox, outcome);
  const record: FunctionExecutionRecord = {
    id,
    trigger: outcome.trigger,
    cause: {
      ref: redactActiveSecretString(outcome.ref),
      params: redactActiveSecretValue(outcome.params),
    },
    startedAt: outcome.startedAt,
    durationMs: outcome.durationMs,
    status: outcome.status,
  };
  if (outcome.codebase !== undefined) record.codebase = outcome.codebase;
  if (outcome.status === 'fulfilled') record.result = redactActiveSecretValue(outcome.result);
  if (outcome.status === 'rejected') {
    record.error = redactActiveSecretString(outcome.error ?? 'Unknown error');
  }
  if (outcome.retryConfig !== undefined) record.retryConfig = outcome.retryConfig;
  return record;
}

/** Every run at or after `since`, in the order they finished. */
export function listExecutions(
  sandbox: LocalSandbox,
  since?: number,
): FunctionExecutionRecord[] {
  const records = listFunctionsExecutions(sandbox).map((entry, index) => toRecord(entry, index + 1));
  if (since === undefined) return records;
  return records.filter((record) => record.startedAt >= since);
}
