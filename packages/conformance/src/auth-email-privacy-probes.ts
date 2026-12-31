#!/usr/bin/env bun
/**
 * Manual-dispatch modular Firebase Auth oracle probe runner
 * (`rig: 'auth-email-privacy'`).
 *
 * Executes probes under `packages/conformance/probes/auth/*.ts` declaring
 * `rig: 'auth-email-privacy'`. Prints an inert preview unless `--write` /
 * `--capture` is passed.
 *
 * Usage:
 *   bun run packages/conformance/src/auth-email-privacy-probes.ts
 *   bun run packages/conformance/src/auth-email-privacy-probes.ts --write --probe <name>
 */
import { runModularProbesCli, type ModularProbeRigConfig } from './sdk-probes.ts';

export const AUTH_EMAIL_PRIVACY_RIG_CONFIG: ModularProbeRigConfig = {
  rig: 'auth-email-privacy',
  scriptPath: 'packages/conformance/src/auth-email-privacy-probes.ts',
  versionField: 'fbSdkVersion',
};

export async function runAuthEmailPrivacyProbesCli(
  argv: readonly string[],
  env?: NodeJS.ProcessEnv,
  exitOnCli = true,
): Promise<void> {
  await runModularProbesCli({
    config: AUTH_EMAIL_PRIVACY_RIG_CONFIG,
    argv,
    env,
    exitOnCli,
  });
}

if (import.meta.main) {
  await runAuthEmailPrivacyProbesCli(process.argv.slice(2));
}
