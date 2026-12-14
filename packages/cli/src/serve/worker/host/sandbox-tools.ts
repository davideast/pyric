/**
 * Executes browser-safe dotted `<tool>.<method>` surface records inside the
 * SharedWorker / HostedRuntime `handleTool` seam so Studio reuses the exact
 * same validated handlers as CLI and MCP without widening the frozen worker
 * `op` dispatch table (`dispatch-table.test.ts`).
 */
import { callMethod } from '../../../bridge/surface/method-call.js';
import {
  stampRecord,
  type SandboxMethod,
  type SandboxMethodRecord,
} from '../../../bridge/surface/method-types.js';
import { createSandboxSurfaceContext } from '../../../bridge/surface/sandbox-context.js';
import type { OperationResult, SurfaceContext } from '../../../bridge/surface/types.js';
import aiLogicClearScripts from '../../../bridge/surface/methods/ai_logic/clearScripts.js';
import aiLogicScript from '../../../bridge/surface/methods/ai_logic/script.js';
import aiLogicScripts from '../../../bridge/surface/methods/ai_logic/scripts.js';
import aiLogicStatus from '../../../bridge/surface/methods/ai_logic/status.js';
import appCheckClearConsumed from '../../../bridge/surface/methods/app_check/clearConsumed.js';
import appCheckConsumed from '../../../bridge/surface/methods/app_check/consumed.js';
import appCheckStatus from '../../../bridge/surface/methods/app_check/status.js';
import appCheckTokens from '../../../bridge/surface/methods/app_check/tokens.js';
import crashlyticsClear from '../../../bridge/surface/methods/crashlytics/clear.js';
import crashlyticsDeleteUnsentReports from '../../../bridge/surface/methods/crashlytics/deleteUnsentReports.js';
import crashlyticsExport from '../../../bridge/surface/methods/crashlytics/export.js';
import crashlyticsInspect from '../../../bridge/surface/methods/crashlytics/inspect.js';
import crashlyticsList from '../../../bridge/surface/methods/crashlytics/list.js';
import crashlyticsSendUnsentReports from '../../../bridge/surface/methods/crashlytics/sendUnsentReports.js';
import crashlyticsSetCollectionEnabled from '../../../bridge/surface/methods/crashlytics/setCollectionEnabled.js';
import crashlyticsSetRetention from '../../../bridge/surface/methods/crashlytics/setRetention.js';
import messagingDeliveries from '../../../bridge/surface/methods/messaging/deliveries.js';
import messagingTokens from '../../../bridge/surface/methods/messaging/tokens.js';
import type { HostCtx } from '../host-context.js';
import { hostDatabaseInstances } from './rtdb-instance-catalog.js';

const ENTRIES: ReadonlyArray<readonly [string, string, SandboxMethodRecord]> = [
  ['ai_logic', 'status', aiLogicStatus],
  ['ai_logic', 'scripts', aiLogicScripts],
  ['ai_logic', 'script', aiLogicScript],
  ['ai_logic', 'clearScripts', aiLogicClearScripts],
  ['app_check', 'status', appCheckStatus],
  ['app_check', 'tokens', appCheckTokens],
  ['app_check', 'consumed', appCheckConsumed],
  ['app_check', 'clearConsumed', appCheckClearConsumed],
  ['crashlytics', 'list', crashlyticsList],
  ['crashlytics', 'inspect', crashlyticsInspect],
  ['crashlytics', 'clear', crashlyticsClear],
  ['crashlytics', 'export', crashlyticsExport],
  ['crashlytics', 'setCollectionEnabled', crashlyticsSetCollectionEnabled],
  ['crashlytics', 'setRetention', crashlyticsSetRetention],
  ['crashlytics', 'sendUnsentReports', crashlyticsSendUnsentReports],
  ['crashlytics', 'deleteUnsentReports', crashlyticsDeleteUnsentReports],
  ['messaging', 'tokens', messagingTokens],
  ['messaging', 'deliveries', messagingDeliveries],
];

const WORKER_SURFACE_METHODS: ReadonlyMap<string, SandboxMethod> = new Map(
  ENTRIES.map(([owner, name, record]) => {
    const stamped = stampRecord(owner, name, record);
    return [stamped.key, stamped] as const;
  }),
);

async function flushAfterSurfaceWrite(ctx: HostCtx, name: string): Promise<void> {
  if (ctx.flushPersistence !== undefined) {
    return ctx.flushPersistence();
  }
  try {
    await ctx.sandbox.flush?.();
  } catch (error) {
    console.warn(`[pyric worker] persistence flush after ${name} failed:`, error);
  }
}

/** Report whether a dotted worker surface method is a read or write, or undefined if unknown. */
export function workerSurfaceMethodEffect(name: string): 'read' | 'write' | undefined {
  const method = WORKER_SURFACE_METHODS.get(name);
  if (method === undefined) return undefined;
  return method.effect === 'read' ? 'read' : 'write';
}

/**
 * Run a registered worker surface method if `name` matches one; returns `null`
 * to fall through to `buildSandboxDispatcher`.
 */
export async function dispatchWorkerSurfaceMethod(
  ctx: HostCtx,
  name: string,
  args: Record<string, unknown>,
): Promise<OperationResult | null> {
  const method = WORKER_SURFACE_METHODS.get(name);
  if (method === undefined) {
    return null;
  }
  const surfaceCtx = createSandboxSurfaceContext(ctx.sandbox, async () =>
    hostDatabaseInstances(ctx),
  );
  const result = await callMethod(method, args, surfaceCtx as SurfaceContext, false);
  if (result.ok && method.effect !== 'read') {
    await flushAfterSurfaceWrite(ctx, name);
  }
  return result;
}
