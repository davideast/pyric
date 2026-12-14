// In the default sandbox AI mode, firebase/app-check is Pyric's mirror: an app
// that calls initializeAppCheck on its first run gets a working handle and
// tokens shaped like production's, with no reCAPTCHA or App Check request
// leaving the browser. A server that initializes firebase-admin the usual
// way, with only `cert(serviceAccount)`, finds its project in the service
// account's project_id and verifies the page's token (#1294).
//
// Firebase AI Logic refuses requests without an App Check token once a project
// enforces it, and the sandbox always does (#1291), on every plane: the Node host,
// the SharedWorker, the in-page sandbox and a registered Node process. An app
// that never initialized App Check gets an enforced project's 401; one that
// initialized it before or after getAI answers (matching @firebase/ai@3.2.0 /
// firebase@13.5.0 lazy lookup), with or without the debug provider, and with
// limited-use tokens. Pyric's guidance prints in
// the dev server terminal and the browser console beside the error, on every
// plane, including a page whose only Firebase services are App Check and AI
// Logic on the in-page sandbox (#1638). A registered Node process gets
// guidance it can follow there: the debug token on globalThis beside a
// CustomProvider, then a minted token, and nothing that needs `self` or
// `document` (#1639).
//
// With no debug token set, production calls an app's CustomProvider and sends
// the token it returns, and so does the sandbox (#1642): a provider backed by
// a server that mints with firebase-admin's createToken answers, and one that
// returns a token that is not an App Check token, or rejects, gets the 401.
// With limited-use tokens a rejecting provider sends no request: the call
// fails with the SDK's `Error fetching from <url>: <message>` wrapper.
//
// A server has no `document`, so the Firebase SDK's reCAPTCHA providers throw
// `ReferenceError: document is not defined` from initializeAppCheck there,
// debug token or not, and so does the sandbox (#1643): in a registered Node
// process, and in a server-rendered module that imports the app's shared
// firebase.ts. A server attests with a CustomProvider instead.
import assert from 'node:assert/strict';
import { scenario, type App, type DevServer } from '../driver.ts';

declare function runAppCheck(): Promise<Record<string, unknown>>;
declare function runSharedAppCheck(): Promise<Record<string, unknown>>;
declare function runAiChecks(tag: string, tokenUrl: string): Promise<Record<string, unknown>>;

const NO_DOCUMENT = { name: 'ReferenceError', message: 'document is not defined' };

/**
 * What the real SDK does in plain Node (firebase@13.5.0 / @firebase/app-check@0.14.0):
 * a failed initializeAppCheck does not leave a registered instance behind, so retries
 * with the same or different site key re-throw ReferenceError: document is not defined.
 */
const RECAPTCHA_WITHOUT_DOCUMENT = { first: NO_DOCUMENT, sameOptions: NO_DOCUMENT, otherSiteKey: NO_DOCUMENT };
const RECAPTCHA_CHECKS = {
  ReCaptchaV3Provider: { noDebug: RECAPTCHA_WITHOUT_DOCUMENT, debug: RECAPTCHA_WITHOUT_DOCUMENT },
  ReCaptchaEnterpriseProvider: { noDebug: RECAPTCHA_WITHOUT_DOCUMENT, debug: RECAPTCHA_WITHOUT_DOCUMENT },
};

function loggedJson(output: string, label: string): unknown {
  const line = output.match(new RegExp(`^${label} (.*)$`, 'm'));
  const payload = line?.[1];
  assert.ok(payload !== undefined, output);
  return JSON.parse(payload);
}

/** An enforced project's refusal (capture `app-check-ai-gate-wire`, #1300). */
const GATE_MESSAGE = 'Firebase App Check token is invalid.';
/**
 * Apps `runAiChecks` leaves refused: one with no App Check on each backend,
 * and the two whose CustomProvider returns an invalid token or rejects.
 * (`getAiFirst` succeeds under firebase@13.5.0 lazy App Check resolution.)
 */
const REFUSED_APPS_PER_RUN = 4;

/**
 * The refusal sentence both hints open with: enforcement is set per project in
 * production, and a project that delayed it answers without a token until
 * January 21, 2027 (#1834).
 */
const PER_PROJECT = 'In production, enforcement is set per project; one that delayed it answers without a token until January 21, 2027\\.';
const HINT = new RegExp(`${PER_PROJECT} Call initializeAppCheck\\(app, \\{ provider \\}\\) before getAI\\(app\\)\\.`);
/**
 * The guidance a server process prints, as build/ai-logic.md gives it: the
 * debug token on globalThis beside a CustomProvider, then a token the server
 * mints with firebase-admin.
 */
const SERVER_HINT = new RegExp(`\\[pyric\\/ai\\] .*${PER_PROJECT} This process has no document, so the reCAPTCHA providers throw here\\. For local development, set globalThis\\.FIREBASE_APPCHECK_DEBUG_TOKEN = true, then call initializeAppCheck\\(app, \\{ provider: new CustomProvider\\(\\{ getToken \\}\\) \\}\\) before getAI\\(app\\)\\..*getAppCheck\\(\\)\\.createToken\\(appId\\)`);

const AI_ORIGIN = 'https://firebasevertexai.googleapis.com/v1beta/projects/sandbox';

/**
 * The SDK's `RequestURL` (@firebase/ai 2.12.0): Google AI's path is
 * `models/<model>`, Vertex AI's is `locations/<location>/publishers/google/models/<model>`,
 * and a stream adds `alt=sse` (#1640). The sandbox keeps project `sandbox`.
 */
function requestUrl(op: string, location?: string): string {
  const model = location === undefined
    ? 'models/gemini-flash-lite-latest'
    : `locations/${location}/publishers/google/models/gemini-flash-lite-latest`;
  const query = op === 'streamGenerateContent' ? '?alt=sse' : '';
  return `${AI_ORIGIN}/${model}:${op}${query}`;
}

function refusal(op: string, location?: string) {
  return {
    code: 'fetch-error',
    status: 401,
    message: `AI: Error fetching from ${requestUrl(op, location)}: [401 Unauthorized] ${GATE_MESSAGE} (AI/fetch-error)`,
  };
}

function expected(targetKind: string) {
  return {
    targetKind,
    noAppCheck: {
      generateContent: refusal('generateContent'),
      generateContentStream: refusal('streamGenerateContent'),
      countTokens: refusal('countTokens'),
    },
    vertexNoAppCheck: {
      generateContent: refusal('generateContent', 'europe-west4'),
      generateContentStream: refusal('streamGenerateContent', 'europe-west4'),
    },
    appCheckFirst: { generateContent: 'answered', generateContentStream: 'answered', countTokens: 'answered' },
    getAiFirst: 'answered',
    debugProvider: 'answered',
    limitedUse: 'answered',
    customProvider: {
      valid: { providerCalled: true, result: 'answered' },
      invalidToken: { providerCalled: true, result: refusal('generateContent') },
      rejects: { providerCalled: true, result: refusal('generateContent') },
      limitedUseRejects: {
        providerCalled: true,
        result: {
          code: 'error',
          status: null,
          message: `AI: Error fetching from ${requestUrl('generateContent')}: attestation failed (AI/error)`,
        },
      },
    },
  };
}

/** GET /ssr/app-check: the module importing the shared firebase.ts, and the one with a CustomProvider. */
async function assertSsrAppCheck(server: DevServer, tokenUrl: string): Promise<void> {
  const response = await fetch(`${server.url}/ssr/app-check?token=${encodeURIComponent(tokenUrl)}`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    sharedFirebase: { ok: false, ...NO_DOCUMENT },
    customProvider: { ok: true, value: { providerCalls: 1, sameToken: true } },
  });
}

async function openPage(app: App, host: DevServer) {
  const page = await app.page(host.url);
  await page.waitForFunction(() => 'runAiChecks' in window);
  return page;
}

function consoleHints(app: App): number {
  return app.browserLog.filter((line) => line.includes('console.warn') && HINT.test(line)).length;
}

export default scenario(async (app) => {
  const host = await app.step('start the hosted dev server', () => app.devServer());

  const external: string[] = [];
  await app.step('record any request to reCAPTCHA or App Check', async () => {
    const context = await app.browser();
    for (const pattern of ['https://www.google.com/recaptcha/**', 'https://www.gstatic.com/**', 'https://firebaseappcheck.googleapis.com/**']) {
      await context.route(pattern, (route) => {
        external.push(route.request().url());
        return route.abort();
      });
    }
  });

  const tokenUrl = await app.step('start the server a CustomProvider gets its token from', async () => {
    const port = await app.freePort();
    const server = app.serverProcess('token-server.mjs', [], { env: { PYRIC_SANDBOX: `remote:${host.url}`, TOKEN_PORT: String(port) } });
    await server.waitForLog(/token-server listening/);
    return `http://127.0.0.1:${port}/app-check-token`;
  });

  const page = await app.step('open the page', async () => {
    const page = await app.page(host.url);
    await page.waitForFunction(() => 'runAppCheck' in window);
    return page;
  });

  await app.step('initializeAppCheck, getToken, getLimitedUseToken, and onTokenChanged work', async () => {
    const result = await page.evaluate(() => runAppCheck());
    assert.deepEqual(result, {
      segments: 3,
      cached: true,
      limitedDiffers: true,
      limitedTtl: 300,
      sub: '1:123456789012:web:abcdef0123456789',
      aud: ['projects/123456789012', 'projects/my-real-project'],
      iss: 'https://firebaseappcheck.googleapis.com/123456789012',
      ttl: 3600,
      listenerSawFirst: true,
      twice: 'appCheck/already-initialized',
    });
  });

  await app.step('Node host: AI Logic without App Check gets production\'s 401, with App Check it answers', async () => {
    const since = host.process.mark();
    const result = await page.evaluate((url) => runAiChecks('node-host', url), tokenUrl);
    assert.deepEqual(result, expected('transport'));
    await host.process.waitForLog(HINT, { since });
  });

  await app.step('the page console carries pyric\'s guidance once per refused app', () => {
    // runAiChecks refuses five apps (see REFUSED_APPS_PER_RUN).
    assert.equal(consoleHints(app), REFUSED_APPS_PER_RUN, app.browserLog.join('\n'));
  });

  await app.step('the page\'s shared firebase.ts initializes App Check with reCAPTCHA', async () => {
    assert.deepEqual(await page.evaluate(() => runSharedAppCheck()), { tokenSegments: 3 });
  });

  const node = await app.step('a registered Node process runs the App Check and AI Logic checks', async () => {
    // PYRIC_SANDBOX=local: the process runs its own sandbox, in process.
    const { output } = await app.serverScript('ai-server.mjs', [tokenUrl], { env: { PYRIC_SANDBOX: 'local' }, timeoutMs: 60_000 });
    return output;
  });

  await app.step('a registered Node process: initializeAppCheck with reCAPTCHA throws document is not defined', () => {
    assert.deepEqual(loggedJson(node, 'recaptcha-checks'), RECAPTCHA_CHECKS);
  });

  await app.step('a registered Node process with a CustomProvider gets the same refusal and the same answers', () => {
    assert.deepEqual(loggedJson(node, 'ai-checks'), expected('sandbox'));
  });

  await app.step('a registered Node process: the guidance names a CustomProvider and nothing that throws in Node', () => {
    assert.match(node, SERVER_HINT);
    assert.doesNotMatch(node, HINT);
    assert.doesNotMatch(node, /self\.FIREBASE_APPCHECK_DEBUG_TOKEN/);
  });

  await app.step('a server-rendered module: the shared firebase.ts throws document is not defined, a CustomProvider works', () =>
    assertSsrAppCheck(host, tokenUrl));

  const workerHost = await app.step('start a SharedWorker dev server', () =>
    app.devServer({ name: 'shared-worker-dev-server', env: { SANDBOX_APP_CHECK_PLANE: 'shared-worker' } }));

  await app.step('SharedWorker dev server, server-rendered module: the same throw, and a CustomProvider works', () =>
    assertSsrAppCheck(workerHost, tokenUrl));

  await app.step('SharedWorker: the same refusal and the same answers', async () => {
    const workerPage = await openPage(app, workerHost);
    const since = workerHost.process.mark();
    const result = await workerPage.evaluate((url) => runAiChecks('shared-worker', url), tokenUrl);
    assert.deepEqual(result, expected('transport'));
    await workerHost.process.waitForLog(HINT, { since });
  });

  // A fresh dev server: the SharedWorker one already printed this refusal, and
  // a dev server prints a repeat only once. The page uses only App Check and
  // AI Logic, so nothing but the AI entry can relay the refusal (#1638).
  const inPageHost = await app.step('start a dev server for the in-page sandbox', () =>
    app.devServer({ name: 'in-page-dev-server', env: { SANDBOX_APP_CHECK_PLANE: 'shared-worker' } }));

  await app.step('in-page sandbox: the same refusal and the same answers, with the hint in the terminal', async () => {
    const context = await app.browser();
    await context.addInitScript(() => {
      (globalThis as { __PYRIC_FORCE_INPAGE__?: boolean }).__PYRIC_FORCE_INPAGE__ = true;
    });
    const inPage = await openPage(app, inPageHost);
    const hintsBefore = consoleHints(app);
    const since = inPageHost.process.mark();
    const result = await inPage.evaluate((url) => runAiChecks('in-page', url), tokenUrl);
    assert.deepEqual(result, expected('sandbox'));
    assert.equal(consoleHints(app) - hintsBefore, REFUSED_APPS_PER_RUN, app.browserLog.join('\n'));
    await inPageHost.process.waitForLog(HINT, { since });
  });

  await app.step('no request left the browser for reCAPTCHA or App Check', () => {
    assert.deepEqual(external, []);
  });

  const adminVerify = await app.step('a server initialized with only cert(serviceAccount) verifies the page token', async () => {
    const token = await page.evaluate(() => (window as unknown as { appCheckToken: string }).appCheckToken);
    const { output } = await app.serverScript('admin-server.mjs', [token], {
      env: { PYRIC_SANDBOX: `remote:${host.url}` },
      timeoutMs: 30_000,
    });
    const line = output.match(/^verify (.*)$/m);
    const payload = line?.[1];
    assert.ok(payload !== undefined, `no verify line in:\n${output}`);
    const parsed = JSON.parse(payload) as {
      ok: boolean;
      appId: string;
      aud: string[];
      sameCredential: boolean;
      hasProjectId: boolean;
      options: Record<string, unknown>;
    };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.appId, '1:123456789012:web:abcdef0123456789');
    assert.deepEqual(parsed.aud, ['projects/123456789012', 'projects/my-real-project']);
    return parsed;
  });

  await app.step('the server app keeps credential in app.options without copying projectId', () => {
    assert.equal(adminVerify.sameCredential, true);
    assert.equal(adminVerify.hasProjectId, false);
    assert.equal(adminVerify.options.projectId, undefined);
    assert.deepEqual(adminVerify.options, { credential: {} });
  });
});
