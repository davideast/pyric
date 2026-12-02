import type { FirebaseApp, FirebaseOptions } from 'pyric/app';
import { createAppForSandbox } from 'pyric/app/internal';
import { getCrashlyticsBroker } from 'pyric/crashlytics/internal';
import { initializeSandbox } from 'pyric/sandbox';
import {
  clearConsumedAppCheckTokens,
  consumeAppCheckToken,
  extractAppCheckTokenClaimsMeta,
  listAppCheckTokenRecords,
  listConsumedAppCheckTokens,
} from 'pyric/sandbox/internal';

export {
  clearConsumedAppCheckTokens,
  consumeAppCheckToken,
  extractAppCheckTokenClaimsMeta,
  getCrashlyticsBroker,
  listAppCheckTokenRecords,
  listConsumedAppCheckTokens,
};

/**
 * Run an entry-path check against an isolated sandbox/app without importing
 * harness-only `pyric/sandbox*` or `pyric/app/internal` APIs inside `entry-path/`.
 */
export async function withIsolatedSandboxApp(
  options: FirebaseOptions,
  name: string,
  fn: (ctx: { sandbox: ReturnType<typeof initializeSandbox>; app: FirebaseApp }) => Promise<void>,
): Promise<void> {
  const sandbox = initializeSandbox();
  try {
    const app = createAppForSandbox(sandbox, options, name);
    await fn({ sandbox, app });
  } finally {
    sandbox.dispose();
  }
}
