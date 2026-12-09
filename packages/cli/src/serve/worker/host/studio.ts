/**
 * SharedWorker host — Pyric Studio control ops.
 *
 * The sandbox-snapshot export Studio forks for rules re-run (`getSnapshot`).
 * Kept as its own family to mirror the client's `studio` module.
 *
 * Routed here by the host dispatcher. Never imports the dispatcher.
 */

import type { SandboxSnapshot } from 'pyric/sandbox';
import {
  getDatabaseEnv,
  isFirestoreDatabaseLockedByDefault,
  listDeclaredFirestoreDatabases,
} from 'pyric/firestore/internal';
import { Path as RulesPath } from 'pyric/rules/internal';
import { resetHostSandbox } from './rules.js';
import { hostDatabaseInstances } from './rtdb-instance-catalog.js';

import type { OpMessage } from '../protocol.js';
import {
  type HostCtx,
  type PortLike,
  bestEffortFlush,
  fail,
  hostProjectId,
  ok,
} from '../host-context.js';
import { restoreFirestoreSubscriptions } from './subscriptions.js';

/**
 * Encode a live sandbox Firestore value into a plain JSON-safe wire tree with
 * zero binary buffers (`Uint8Array`) or prototype-dependent class instances:
 *   - `RulesValue` / SDK instances with `.toJSON()` serialize to their marker
 *     objects (`{ __type: 'timestamp' | 'bytes' | 'latlng' | 'reference' | 'duration' }`,
 *     `{ __type__: '__vector__', value }`, etc.); `Path` also retains bindings.
 *   - Plain user maps containing `type`, `__type`, or `__type__` escape into
 *     `{ type: 'pyric/map/1.0', fields }` so client rehydration never mistakes
 *     user data for a wrapper marker.
 *   - Non-JSON IEEE-754 numbers (`NaN`, `±Infinity`, `-0`) use `{ __type: 'number', value }`
 *     so they survive both `MessagePort` and JSON relay transports losslessly.
 */
function encodeSnapshotValue(value: unknown): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return { __type: 'number', value: 'NaN' };
    if (value === Infinity) return { __type: 'number', value: 'Infinity' };
    if (value === -Infinity) return { __type: 'number', value: '-Infinity' };
    if (Object.is(value, -0)) return { __type: 'number', value: '-0' };
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(encodeSnapshotValue);
  }
  if (typeof value === 'object') {
    if (value instanceof RulesPath) {
      const hasBindings = Object.keys(value.bindings).length > 0;
      return hasBindings
        ? { __type: 'path', segments: [...value.segments], bindings: { ...value.bindings } }
        : { __type: 'path', segments: [...value.segments] };
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null && typeof (value as { toJSON?: unknown }).toJSON === 'function') {
      return (value as { toJSON(): unknown }).toJSON();
    }
    const fields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      fields[k] = encodeSnapshotValue(v);
    }
    const hasMarkerField = Object.hasOwn(fields, 'type')
      || Object.hasOwn(fields, '__type')
      || Object.hasOwn(fields, '__type__')
      || Object.hasOwn(fields, '__sentinel')
      || Object.hasOwn(fields, '_methodName')
      || Object.hasOwn(fields, 'typeName')
      || (Object.hasOwn(fields, 'id') && Object.hasOwn(fields, 'path'));
    if (hasMarkerField) return { type: 'pyric/map/1.0', fields };
    return fields;
  }
  return value;
}

interface EncodedHostRtdbInstances {
  defaultInstance?: string;
  projectId?: string;
  named: string[];
}

interface EncodedHostSandboxSnapshot extends SandboxSnapshot {
  firestoreDeclared?: string[];
  firestoreDatabases?: Record<string, Record<string, Record<string, unknown>>>;
  firestoreDatabaseRules?: Record<string, string>;
  firestoreLocked?: string[];
  rtdbInstances?: EncodedHostRtdbInstances;
}

function encodeSandboxSnapshot(raw: SandboxSnapshot, ctx: HostCtx): EncodedHostSandboxSnapshot {
  const { sandbox } = ctx;
  const firestore: Record<string, Record<string, unknown>> = {};
  for (const [docPath, docData] of Object.entries(raw.firestore)) {
    firestore[docPath] = encodeSnapshotValue(docData) as Record<string, unknown>;
  }
  const out: EncodedHostSandboxSnapshot = { firestore, services: raw.services };
  if (raw.firestoreRules !== undefined) out.firestoreRules = raw.firestoreRules;
  if (raw.firestoreWrappers !== undefined) out.firestoreWrappers = raw.firestoreWrappers;
  if (raw.firestoreUnescapedMaps !== undefined) out.firestoreUnescapedMaps = raw.firestoreUnescapedMaps;

  const declared = listDeclaredFirestoreDatabases(sandbox);
  if (declared.length > 0) {
    out.firestoreDeclared = declared;
    const firestoreDatabases: Record<string, Record<string, Record<string, unknown>>> = {};
    const firestoreDatabaseRules: Record<string, string> = {};
    const firestoreLocked: string[] = [];
    let hasNamedRules = false;
    for (const dbId of declared) {
      const env = getDatabaseEnv(sandbox, dbId);
      const rawDocs = env.snapshot();
      const encodedDocs: Record<string, Record<string, unknown>> = {};
      for (const [docPath, docData] of Object.entries(rawDocs)) {
        encodedDocs[docPath] = encodeSnapshotValue(docData) as Record<string, unknown>;
      }
      firestoreDatabases[dbId] = encodedDocs;
      const explicitRules = env.getExplicitRules();
      if (explicitRules !== null && explicitRules.length > 0) {
        firestoreDatabaseRules[dbId] = explicitRules;
        hasNamedRules = true;
      }
      if (isFirestoreDatabaseLockedByDefault(sandbox, dbId)) {
        firestoreLocked.push(dbId);
      }
    }
    out.firestoreDatabases = firestoreDatabases;
    if (hasNamedRules) {
      out.firestoreDatabaseRules = firestoreDatabaseRules;
    }
    if (firestoreLocked.length > 0) {
      out.firestoreLocked = firestoreLocked;
    }
  }

  const rtdbCatalog = hostDatabaseInstances(ctx).known();
  const projectId = hostProjectId(ctx);
  if (rtdbCatalog.defaultInstance !== undefined || rtdbCatalog.named.length > 0) {
    out.rtdbInstances = {
      ...(rtdbCatalog.defaultInstance !== undefined
        ? { defaultInstance: rtdbCatalog.defaultInstance }
        : {}),
      ...(projectId !== undefined && projectId.length > 0 ? { projectId } : {}),
      named: [...rtdbCatalog.named],
    };
  }
  return out;
}

/** The Studio control op methods routed to {@link handleStudioOp}. */
const STUDIO_METHODS = new Set<string>([
  'getSnapshot',
  'resetAll',
]);

export function isStudioOp(method: OpMessage['method']): boolean {
  return STUDIO_METHODS.has(method);
}

export async function handleStudioOp(
  ctx: HostCtx,
  port: PortLike,
  msg: OpMessage,
): Promise<void> {
  switch (msg.method) {
    case 'getSnapshot': {
      // Export the current sandbox snapshot (Pyric Studio rules re-run): Studio
      // forks it locally to test edited rules / re-issue as the user on a branch.
      ok(port, msg.id, encodeSandboxSnapshot(ctx.sandbox.snapshot(), ctx));
      break;
    }

    case 'resetAll': {
      // Sandbox-owned full reset (issue #359): the ONE wipe-everything path.
      // `resetAll` iterates the worker sandbox's persistable-service registry,
      // so auth users, the RTDB tree, AND storage objects clear along with the
      // Firestore env — Studio can't forget a service the sandbox knows about.
      // Awaited (storage clears IndexedDB stores) before the ack. Op-level
      // failures reply as errors; per-service reset failures ride the reply
      // payload's `errors` so Studio can surface a half-clear instead of
      // reporting a clean reset.
      try {
        // Flush any un-debounced events before wiping so the subsequent empty
        // flush rotates a non-empty capture to `.pyric/previous-session.json`.
        if (ctx.sandbox.history().length > 0) {
          await ctx.captureFlush?.();
        }
        const { errors } = await resetHostSandbox(ctx, 'all', () => ctx.sandbox.resetAll());
        // The server capture (`.pyric/last-session.json`) persists the event
        // history a rebooting worker re-primes into Traffic. Flush the empty
        // capture before re-attaching listeners so `.pyric/last-session.json`
        // rotates into `.pyric/previous-session.json` before `listener_attach`
        // events land, and a worker death cannot resurrect wiped events.
        await ctx.captureFlush?.();
        restoreFirestoreSubscriptions(ctx);
        // The hosted policy waits for earlier saves and persists the cleared state.
        await bestEffortFlush(ctx, msg.method);
        ok(port, msg.id, { errors });
      } catch (e) {
        const isError = e instanceof Error;
        if (isError) fail(port, msg.id, e);
        else fail(port, msg.id, new Error(String(e)));
      }
      break;
    }

    default: {
      fail(port, msg.id, new Error(`Unknown method: ${String(msg.method)}`));
    }
  }
}
