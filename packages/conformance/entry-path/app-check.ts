/**
 * Entry-path conformance program — `pyric/app` + `pyric/app-check`.
 *
 * Verifies import -> initialize -> mint standard + limited-use token ->
 * metadata-only read (no raw JWT leaked) -> consume + clear cleanup.
 */
import { initializeApp } from 'pyric/app';
import {
  CustomProvider,
  getLimitedUseToken,
  getToken,
  initializeAppCheck,
} from 'pyric/app-check';
import {
  clearConsumedAppCheckTokens,
  consumeAppCheckToken,
  extractAppCheckTokenClaimsMeta,
  listAppCheckTokenRecords,
  listConsumedAppCheckTokens,
  withIsolatedSandboxApp,
} from '../entry-path-support/telemetry.ts';

export async function run(): Promise<void> {
  initializeApp({ projectId: 'entry-path-project' });
  const globals = globalThis as { FIREBASE_APPCHECK_DEBUG_TOKEN?: unknown };
  const prevDebug = globals.FIREBASE_APPCHECK_DEBUG_TOKEN;
  try {
    globals.FIREBASE_APPCHECK_DEBUG_TOKEN = true;
    await withIsolatedSandboxApp(
      {
        apiKey: 'demo',
        projectId: 'entry-path-project',
        appId: '1:100:web:entry-path-app-check',
      },
      'entry-path-app-check',
      async ({ sandbox, app }) => {
        const appCheck = initializeAppCheck(app, {
          provider: new CustomProvider({
            getToken: async () => ({
              token: 'unused-under-debug',
              expireTimeMillis: Date.now() + 3_600_000,
            }),
          }),
        });

        const std = await getToken(appCheck);
        const cached = await getToken(appCheck, false);
        if (cached.token !== std.token) {
          throw new Error('getToken(appCheck, false) did not return the cached token');
        }
        const limited = await getLimitedUseToken(appCheck);
        const records = listAppCheckTokenRecords(sandbox);
        if (records.length !== 2) {
          throw new Error(`Expected 2 minted App Check records, got ${records.length}`);
        }
        const serialized = JSON.stringify(records);
        if (serialized.includes(std.token) || serialized.includes(limited.token)) {
          throw new Error('App Check observability records leaked a raw JWT string');
        }

        const jti = extractAppCheckTokenClaimsMeta(limited.token).jti ?? 'entry-path-jti';
        const firstConsume = consumeAppCheckToken(sandbox, jti);
        if (firstConsume.alreadyConsumed) {
          throw new Error('Fresh limited-use token reported alreadyConsumed');
        }
        if (!listConsumedAppCheckTokens(sandbox).includes(jti)) {
          throw new Error('Consumed App Check token ID was not listed');
        }
        const cleared = clearConsumedAppCheckTokens(sandbox, jti);
        if (cleared.clearedCount !== 1 || listConsumedAppCheckTokens(sandbox).length !== 0) {
          throw new Error(`Unexpected App Check clearConsumed outcome: ${JSON.stringify(cleared)}`);
        }
      },
    );
  } finally {
    if (prevDebug === undefined) delete globals.FIREBASE_APPCHECK_DEBUG_TOKEN;
    else globals.FIREBASE_APPCHECK_DEBUG_TOKEN = prevDebug;
  }
}
