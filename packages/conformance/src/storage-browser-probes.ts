#!/usr/bin/env bun
/**
 * Manual-dispatch modular Firebase Storage browser oracle probe runner
 * (`rig: 'storage-browser'`).
 *
 * Executes probes under `packages/conformance/probes/storage/*.ts` declaring
 * `rig: 'storage-browser'`. Prints an inert preview unless `--write` /
 * `--capture` is passed.
 *
 * Usage:
 *   bun run packages/conformance/src/storage-browser-probes.ts
 *   bun run packages/conformance/src/storage-browser-probes.ts --write --probe <name>
 */
import { runModularProbesCli, type ModularProbeRigConfig } from './sdk-probes.ts';

export const STORAGE_BROWSER_RIG_CONFIG: ModularProbeRigConfig = {
  rig: 'storage-browser',
  scriptPath: 'packages/conformance/src/storage-browser-probes.ts',
  versionField: 'fbSdkVersion',
};

export async function runStorageBrowserProbesCli(
  argv: readonly string[],
  env?: NodeJS.ProcessEnv,
  exitOnCli = true,
): Promise<void> {
  await runModularProbesCli({
    config: STORAGE_BROWSER_RIG_CONFIG,
    argv,
    env,
    exitOnCli,
  });
}

if (import.meta.main) {
  await runStorageBrowserProbesCli(process.argv.slice(2));
}
