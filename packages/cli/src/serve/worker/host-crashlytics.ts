/**
 * SharedWorker and `HostedRuntime` Crashlytics subsystem: routes the 10 shared
 * `crashlytics.*` `worker-op` methods onto the per-sandbox `CrashlyticsBroker`
 * so Web (`firebase/crashlytics`), Android (`com.google.firebase.crashlytics`),
 * iOS (`FirebaseCrashlytics`), and Flutter (`firebase_crashlytics`) clients
 * share one authoritative sandbox state.
 */
import type { LocalSandbox } from 'pyric/sandbox';
import { emitSandboxEvent, makeServiceMutationEvent } from 'pyric/sandbox/internal';
import {
  CrashlyticsBroker,
  getCrashlyticsBroker,
  hasCrashlyticsSymbolMaps,
  mergeCrashlyticsSymbolMaps,
  symbolicateCrashlyticsReport,
  type CrashlyticsSymbolMapsInput,
} from 'pyric/crashlytics/internal';
import {
  bestEffortFlush,
  fail,
  ok,
  type HostCtx,
  type PortLike,
} from './host-context.js';
import type { InboundMessage, OpMessage } from './protocol.js';

const LIVE_CAPTURED_CRASHLYTICS_OPS = new Set<string>([
  'crashlytics.recordError',
  'crashlytics.log',
  'crashlytics.flush',
]);

/** Initializes ephemeral in-memory live Crashlytics capture and event relay when opted in. */
export function initLiveCrashlyticsCapture(
  sandbox: LocalSandbox,
  existingBroker?: CrashlyticsBroker,
  captureEnabled?: boolean,
): { readonly broker: CrashlyticsBroker | undefined; readonly unsubscribe: () => void } {
  const broker = existingBroker ?? (captureEnabled === true ? new CrashlyticsBroker() : undefined);
  const unsub = broker?.onChange(() => {
    emitSandboxEvent(
      sandbox,
      makeServiceMutationEvent({ at: Date.now(), service: 'crashlytics', op: 'reports_flushed', path: 'live', auth: null }),
      { service: 'crashlytics' },
    );
  });
  return { broker, unsubscribe: () => { unsub?.(); } };
}

/** True when `message` is an allowed live-mode Crashlytics client telemetry op. */
export function isLiveCapturedCrashlyticsOp(ctx: HostCtx, message: InboundMessage): boolean {
  return ctx.liveCrashlyticsBroker !== undefined && message.t === 'op' && LIVE_CAPTURED_CRASHLYTICS_OPS.has(message.method);
}

const CRASHLYTICS_METHODS = new Set<string>([
  'crashlytics.recordError',
  'crashlytics.log',
  'crashlytics.flush',
  'crashlytics.setUserId',
  'crashlytics.setCustomKeys',
  'crashlytics.setCollectionEnabled',
  'crashlytics.checkForUnsentReports',
  'crashlytics.sendUnsentReports',
  'crashlytics.deleteUnsentReports',
  'crashlytics.getState',
]);

/** Routing predicate used by `dispatchMessage` in `host/dispatch.ts`. */
export function isCrashlyticsOp(method: string): boolean {
  return CRASHLYTICS_METHODS.has(method);
}

function broker(ctx: HostCtx): CrashlyticsBroker {
  return ctx.liveCrashlyticsBroker ?? getCrashlyticsBroker(ctx.sandbox);
}

/** Registers in-memory Crashlytics symbol maps on the active host broker for `appId`. */
export function registerCrashlyticsSymbolMaps(
  ctx: HostCtx,
  appId: string | undefined,
  maps: CrashlyticsSymbolMapsInput,
): void {
  broker(ctx).setSymbolMaps(appId, maps);
}

async function flushCrashlyticsWrite(
  ctx: HostCtx,
  method: Parameters<typeof bestEffortFlush>[1],
): Promise<void> {
  // Live-mode local capture stays in host memory and never flushes into persisted sandbox state.
  if (ctx.liveCrashlyticsBroker !== undefined) return;
  await bestEffortFlush(ctx, method);
}

export async function handleCrashlyticsOp(
  ctx: HostCtx,
  port: PortLike,
  msg: OpMessage,
): Promise<void> {
  switch (msg.method) {
    case 'crashlytics.recordError': {
      try {
        const result = broker(ctx).recordError({
          appId: msg.appId,
          name: msg.name,
          message: msg.message,
          stack: msg.stack,
          code: msg.code,
          cause: msg.cause,
          fatal: msg.fatal,
          attributes: msg.attributes,
          breadcrumbs: msg.breadcrumbs,
          timestampMs: msg.timestampMs,
          appVersion: msg.appVersion,
          region: msg.region,
          sdkPlatform: msg.sdkPlatform,
          deferred: msg.deferred,
          sourceMap: msg.sourceMap,
          proguardMapping: msg.proguardMapping,
          dsymMap: msg.dsymMap,
        });
        await flushCrashlyticsWrite(ctx, msg.method);
        ok(port, msg.id, result);
      } catch (error) {
        fail(port, msg.id, error);
      }
      break;
    }

    case 'crashlytics.log': {
      try {
        const result = broker(ctx).log({
          appId: msg.appId,
          message: msg.message,
          attributes: msg.attributes,
          timestampMs: msg.timestampMs,
          reportId: msg.reportId,
        });
        await flushCrashlyticsWrite(ctx, msg.method);
        ok(port, msg.id, result);
      } catch (error) {
        fail(port, msg.id, error);
      }
      break;
    }

    case 'crashlytics.flush': {
      try {
        const result = broker(ctx).flush(msg.appId);
        await flushCrashlyticsWrite(ctx, msg.method);
        ok(port, msg.id, result);
      } catch (error) {
        fail(port, msg.id, error);
      }
      break;
    }

    case 'crashlytics.setUserId': {
      try {
        const result = broker(ctx).setUserId(msg.appId, msg.userId, msg.reportId);
        await flushCrashlyticsWrite(ctx, msg.method);
        ok(port, msg.id, result);
      } catch (error) {
        fail(port, msg.id, error);
      }
      break;
    }

    case 'crashlytics.setCustomKeys': {
      try {
        const result = broker(ctx).setCustomKeys(msg.appId, msg.keys, msg.reportId);
        await flushCrashlyticsWrite(ctx, msg.method);
        ok(port, msg.id, result);
      } catch (error) {
        fail(port, msg.id, error);
      }
      break;
    }

    case 'crashlytics.setCollectionEnabled': {
      try {
        const enabled = msg.enabled === undefined ? null : msg.enabled;
        const result = broker(ctx).setCollectionEnabled(msg.appId, enabled);
        await flushCrashlyticsWrite(ctx, msg.method);
        ok(port, msg.id, result);
      } catch (error) {
        fail(port, msg.id, error);
      }
      break;
    }

    case 'crashlytics.checkForUnsentReports': {
      try {
        ok(port, msg.id, broker(ctx).checkForUnsentReports(msg.appId));
      } catch (error) {
        fail(port, msg.id, error);
      }
      break;
    }

    case 'crashlytics.sendUnsentReports': {
      try {
        const result = broker(ctx).sendUnsentReports(msg.appId);
        await flushCrashlyticsWrite(ctx, msg.method);
        ok(port, msg.id, result);
      } catch (error) {
        fail(port, msg.id, error);
      }
      break;
    }

    case 'crashlytics.deleteUnsentReports': {
      try {
        const result = broker(ctx).deleteUnsentReports(msg.appId);
        await flushCrashlyticsWrite(ctx, msg.method);
        ok(port, msg.id, result);
      } catch (error) {
        fail(port, msg.id, error);
      }
      break;
    }

    case 'crashlytics.getState': {
      try {
        const activeBroker = broker(ctx);
        const state = activeBroker.getState(msg.appId);
        const overrideMaps: CrashlyticsSymbolMapsInput = {
          sourceMap: msg.sourceMap,
          proguardMapping: msg.proguardMapping,
          dsymMap: msg.dsymMap,
        };
        const effectiveMaps = mergeCrashlyticsSymbolMaps(
          activeBroker.getSymbolMaps(msg.appId),
          overrideMaps,
        );
        if (hasCrashlyticsSymbolMaps(effectiveMaps)) {
          state.reports = state.reports.map((report) =>
            symbolicateCrashlyticsReport(report, effectiveMaps),
          );
          state.unsentReports = state.unsentReports.map((report) =>
            symbolicateCrashlyticsReport(report, effectiveMaps),
          );
        }
        ok(port, msg.id, state);
      } catch (error) {
        fail(port, msg.id, error);
      }
      break;
    }

    default: {
      fail(port, msg.id, new Error(`Unknown Crashlytics method: ${String((msg as { method?: unknown }).method)}`));
      break;
    }
  }
}
