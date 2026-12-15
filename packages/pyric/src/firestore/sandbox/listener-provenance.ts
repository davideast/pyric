/**
 * Provenance capture and restoration for deferred Firestore snapshot listener
 * evaluations (`fireInitialSnapshot`, write-driven re-evals, metadata acks,
 * rules/auth re-evals, and detach).
 *
 * Listeners evaluate off-stack on a microtask drain (or during an unrelated
 * writer/rules-deploy call). Capturing the registering ambient provenance once
 * at attach time and restoring it with exact replacement prevents re-evals from
 * dropping back to `unattributed`/`app-session` or inheriting an unrelated
 * writer's actor/lens.
 */
import { immutableOperationContext } from '../../sandbox/operation-record.js';
import type { AuthLens, EventProvenance } from '../../sandbox/types/events.js';

export interface ListenerProvenanceBridge {
  captureProvenance(): EventProvenance | undefined;
  runWithExactProvenance<T>(provenance: EventProvenance | undefined, fn: () => T): T;
}

export interface ListenerProvenancePair {
  initial: EventProvenance | undefined;
  steady: EventProvenance | undefined;
}

function cloneProvenance(
  raw: EventProvenance,
  stripReauthorize: boolean,
): EventProvenance {
  const out: EventProvenance = { ...raw };
  if (raw.activity !== undefined) {
    if (!stripReauthorize) {
      out.activity = { ...raw.activity };
    } else {
      const { listenerLifecycle: _omit, ...restActivity } = raw.activity;
      if (Object.keys(restActivity).length > 0) {
        out.activity = restActivity;
      } else {
        delete out.activity;
      }
    }
  }
  return out;
}

export function captureListenerProvenance(
  bridge: ListenerProvenanceBridge | undefined,
): ListenerProvenancePair {
  const raw = bridge?.captureProvenance();
  if (raw === undefined) {
    return { initial: undefined, steady: undefined };
  }
  return {
    initial: cloneProvenance(raw, false),
    steady: cloneProvenance(raw, true),
  };
}

function applyBypassToEntry(
  entry: EventProvenance | undefined,
  bypassRules: boolean,
): EventProvenance | undefined {
  if (entry === undefined) return undefined;
  const currentLens = entry.authLens ?? entry.operationContext?.authLens;
  let nextLens: AuthLens | undefined = currentLens;
  if (bypassRules) {
    nextLens = { mode: 'admin' };
  } else if (currentLens?.mode === 'admin') {
    nextLens = { mode: 'app-session' };
  }
  if (nextLens === currentLens) return entry;
  const updated: EventProvenance = { ...entry };
  if (nextLens !== undefined) {
    updated.authLens = nextLens;
    if (entry.operationContext !== undefined) {
      updated.operationContext = immutableOperationContext({
        ...entry.operationContext,
        authLens: nextLens,
      });
    }
  }
  return updated;
}

export function updateListenerProvenanceAuthLens(
  pair: ListenerProvenancePair | undefined,
  bypassRules: boolean | undefined,
): void {
  if (pair === undefined || bypassRules === undefined) return;
  pair.initial = applyBypassToEntry(pair.initial, bypassRules);
  pair.steady = applyBypassToEntry(pair.steady, bypassRules);
}

export function runInListenerProvenance<T>(
  bridge: ListenerProvenanceBridge | undefined,
  provenance: EventProvenance | undefined,
  fn: () => T,
): T {
  if (bridge === undefined) return fn();
  return bridge.runWithExactProvenance(provenance, fn);
}
