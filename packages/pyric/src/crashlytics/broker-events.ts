/**
 * Best-effort event emission helper for {@link CrashlyticsBroker}.
 *
 * Kept separate from `broker.ts` so event wiring does not bloat the broker file
 * and event emission never throws back into a Crashlytics capture call.
 */
import { getClock } from '../sandbox/clock.js';
import { emitSandboxEvent, makeServiceMutationEvent } from '../sandbox/internal/sandbox-impl.js';
import type { Sandbox } from '../sandbox/types/service.js';
import type { CrashlyticsEventOperation } from './events.js';

/** Emit a Crashlytics `service_mutation` event onto `sandbox`, swallowing errors. */
export function emitCrashlyticsEvent(
  sandbox: Sandbox | undefined,
  op: CrashlyticsEventOperation,
  appId: string,
  detail?: Record<string, unknown>,
): void {
  if (sandbox === undefined) {
    return;
  }
  try {
    emitSandboxEvent(
      sandbox,
      makeServiceMutationEvent({
        at: getClock(sandbox).now(),
        service: 'crashlytics',
        op,
        path: appId,
        auth: null,
        ...(detail !== undefined ? { detail } : {}),
      }),
      { service: 'crashlytics' },
    );
  } catch {
    // Observational -- never let event emission break a Crashlytics operation.
  }
}
