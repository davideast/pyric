/**
 * Zero-dependency `AsyncLocalStorage<boolean>` opt-in scope for
 * `pyricLive({ deployedRules: true })`. Kept separate from
 * `deployed-rules-live.ts` so `@pyric/cli/serve/internal/live-host` can
 * re-export `withDeployedRulesOptIn` without eagerly loading
 * `pyric/sandbox/internal` or `@pyric/rules` during `pyric-live run` startup.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const deployedRulesOptInStorage = new AsyncLocalStorage<boolean>();

/**
 * Runs `fn` inside an async context where live host state creation inherits
 * the explicit `deployedRules` opt-in (`pyricLive({ deployedRules: true })`).
 */
export function withDeployedRulesOptIn<T>(enabled: boolean, fn: () => T): T {
  return deployedRulesOptInStorage.run(enabled === true, fn);
}

/** Whether the current async call tree explicitly opted into deployed rules reading. */
export function isDeployedRulesOptInActive(): boolean {
  return deployedRulesOptInStorage.getStore() === true;
}
