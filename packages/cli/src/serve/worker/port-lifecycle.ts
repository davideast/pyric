import { cleanupPortWithDisconnect } from './host/dispatch.js';
import { createPortLifecycle, type PortLifecycleManager } from './worker-scope-binding.js';

export type { PortLifecycleManager };

/** Create a port-lifecycle manager backed by the full worker host teardown. */
export function createPortLifecycleManager(): PortLifecycleManager {
  return createPortLifecycle(cleanupPortWithDisconnect);
}
