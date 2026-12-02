/**
 * Entry-path conformance program — `pyric/app` + `pyric/ai`.
 *
 * Verifies import -> initialize (with debug App Check attestation) -> script
 * deterministic reply -> generateContent -> read status (`aiStatus`) -> clear
 * scripts cleanup with zero network egress.
 */
import { initializeApp } from 'pyric/app';
import { CustomProvider, initializeAppCheck } from 'pyric/app-check';
import { GoogleAIBackend, getAI, getGenerativeModel } from 'pyric/ai';
import { aiStatus, clearScripts, script } from 'pyric/ai/scripting';
import { withIsolatedSandboxApp } from '../entry-path-support/telemetry.ts';

export async function run(): Promise<void> {
  initializeApp({ projectId: 'entry-path-project' });
  const globals = globalThis as { FIREBASE_APPCHECK_DEBUG_TOKEN?: unknown };
  const prevDebug = globals.FIREBASE_APPCHECK_DEBUG_TOKEN;
  try {
    globals.FIREBASE_APPCHECK_DEBUG_TOKEN = true;
    await withIsolatedSandboxApp(
      {
        apiKey: 'entry-path-api-key',
        projectId: 'entry-path-project',
        appId: '1:100:web:entry-path-ai',
      },
      'entry-path-ai',
      async ({ app }) => {
        initializeAppCheck(app, {
          provider: new CustomProvider({
            getToken: async () => ({
              token: 'unused-under-debug',
              expireTimeMillis: Date.now() + 3_600_000,
            }),
          }),
        });
        const ai = getAI(app, { backend: new GoogleAIBackend() });
        if (getAI(app, { backend: new GoogleAIBackend() }) !== ai) {
          throw new Error('getAI(app) did not return a cached singleton handle');
        }

        script(ai, [{ respond: { text: 'entry-path-ok' } }]);
        const model = getGenerativeModel(ai, { model: 'gemini-2.5-flash' });
        const result = await model.generateContent('ping');
        if (result.response.text() !== 'entry-path-ok') {
          throw new Error(`Unexpected AI response text: ${result.response.text()}`);
        }

        const status = aiStatus(ai);
        if (!status || status.engine !== 'scripted') {
          throw new Error(`Unexpected aiStatus result: ${JSON.stringify(status)}`);
        }

        clearScripts(ai);
      },
    );
  } finally {
    if (prevDebug === undefined) delete globals.FIREBASE_APPCHECK_DEBUG_TOKEN;
    else globals.FIREBASE_APPCHECK_DEBUG_TOKEN = prevDebug;
  }
}
