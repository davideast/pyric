/**
 * SharedWorker host execution for `runsIn: 'sandbox'` surface method records
 * (`{ t: 'method' }` inbound frames, ADR-0020 option A).
 */
import { accountLookupFor } from '../../../bridge/surface/app-session.js';
import { SurfaceIdentity } from '../../../bridge/surface/identity.js';
import { callMethod } from '../../../bridge/surface/method-call.js';
import { sandboxMethodByKey } from '../../../bridge/surface/methods/sandbox-registry.js';
import { createSandboxSurfaceContext } from '../../../bridge/surface/sandbox-context.js';
import { resolveStoredUidIdentity } from '../../../bridge/surface/stored-identity.js';
import type { OperationResult, SurfaceContext } from '../../../bridge/surface/types.js';
import { fail, ok, type HostCtx, type PortLike } from '../host-context.js';
import type { MethodMessage } from '../protocol/method.js';
import { applyMethodAfterCall, runWorkerResetMethod } from './method-after-call.js';
import { hostDatabaseInstances } from './rtdb-instance-catalog.js';

const workerIdentities = new WeakMap<HostCtx, SurfaceIdentity>();

function workerHeldIdentity(ctx: HostCtx): SurfaceIdentity {
  let held = workerIdentities.get(ctx);
  if (held === undefined) {
    held = new SurfaceIdentity(accountLookupFor(ctx.sandbox));
    workerIdentities.set(ctx, held);
  }
  return held;
}

/** True when a `runsIn: 'sandbox'` method mutates durable sandbox state. */
export function isDurableSandboxMethod(key: string): boolean {
  const method = sandboxMethodByKey(key);
  if (method === undefined) return false;
  return (
    (method.effect === 'write' || method.effect === 'destructive')
    && method.operation !== 'switch_auth_identity'
    && method.tool !== 'assurance'
  );
}

async function flushAfterMethodWrite(ctx: HostCtx, key: string): Promise<void> {
  if (ctx.flushPersistence !== undefined) {
    return ctx.flushPersistence();
  }
  try {
    await ctx.sandbox.flush?.();
  } catch (error) {
    console.warn(`[pyric worker] persistence flush after ${key} failed:`, error);
  }
}

/** Execute a `{ t: 'method' }` message against the worker's live sandbox and reply with `res`. */
export async function handleWorkerMethod(
  ctx: HostCtx,
  port: PortLike,
  msg: MethodMessage,
): Promise<void> {
  try {
    const method = sandboxMethodByKey(msg.key);
    if (method === undefined) {
      fail(port, msg.id, new Error(`Unknown sandbox method: ${msg.key}`));
      return;
    }
    const surfaceCtx = createSandboxSurfaceContext(ctx.sandbox, async () =>
      hostDatabaseInstances(ctx),
    );
    surfaceCtx.storageBucketName = () => {
      const named = ctx.appOptions?.storageBucket;
      return typeof named === 'string' ? named : undefined;
    };
    if (ctx.liveCrashlyticsBroker !== undefined) {
      surfaceCtx.liveCrashlyticsBroker = ctx.liveCrashlyticsBroker;
    }
    if (msg.identity !== undefined && typeof msg.identity.mode === 'string') {
      const scopedIdentity = new SurfaceIdentity(accountLookupFor(ctx.sandbox));
      scopedIdentity.switchTo(resolveStoredUidIdentity(surfaceCtx, msg.identity));
      surfaceCtx.identity = scopedIdentity;
    } else {
      surfaceCtx.identity = workerHeldIdentity(ctx);
    }
    const args = msg.args ?? {};
    const call = (): Promise<OperationResult> =>
      callMethod(method, args, surfaceCtx as SurfaceContext, msg.allowProduction);
    const outcome = msg.key === 'sandbox.reset'
      ? await runWorkerResetMethod(ctx, args, call)
      : await call();
    applyMethodAfterCall({ ctx, key: msg.key, args, outcome });
    if (isDurableSandboxMethod(msg.key)) {
      await flushAfterMethodWrite(ctx, msg.key);
    }
    // Pre-serialize via JSON before MessagePort structured clone so Firebase wrapper
    // instances (Timestamp/GeoPoint/Bytes/VectorValue) invoke toJSON() cleanly.
    ok(port, msg.id, JSON.parse(JSON.stringify(outcome)));
  } catch (e) {
    fail(port, msg.id, e);
  }
}
