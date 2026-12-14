// End-to-end Firestore `pyric verify` replay fidelity scenario (#1339):
// - Large-payload `serverTimestamp() == request.time` writes and batched
//   `getAfter()` writes replay cleanly under unchanged rules (`FS2-RPL-2a/2b`).
// - Denied replacing `setDoc`, `increment()`, dotted `updateDoc`, `merge: true`,
//   and plain-update control each report `now-allowed` when candidate rules
//   permit their exact projected after-state (`FS2-RPL-1`, `FS2-SIM-10`).
// - Candidate rules that make a captured list query unprovable report
//   `unsupported`, not `now-denied` (`FS2-COV-1b`).
// - Older recordings lacking captured `requestTime`/`writeMode` still verify
//   and emit the fallback notice once per run.
import assert from 'node:assert/strict';
import { scenario, sleep, type App } from '../driver.ts';

interface Repro {
  signIn(): Promise<string>;
  runSession(): Promise<{
    denials: Record<'replace' | 'inc' | 'dot' | 'merge' | 'plain', string>;
    postCount: number;
  }>;
}
declare const repro: Repro;

interface CapturedRequestEvent {
  kind?: string;
  service?: string;
  method?: string;
  path?: string;
  result?: string;
  at?: number;
  request?: {
    requestTime?: string;
    writeMode?: { kind: string; merge?: boolean };
  };
}

async function pyric(app: App, args: string[]): Promise<string> {
  const { output } = await app.serverScript('pyric.mjs', args);
  return output;
}

async function pyricFails(app: App, args: string[], code: number): Promise<string> {
  let output: string | undefined;
  await assert.rejects(pyric(app, args), (error: Error) => {
    assert.match(error.message, new RegExp(`exited with code ${code}`), error.message);
    output = error.message;
    return true;
  });
  return output ?? '';
}

async function waitForCapture(app: App): Promise<CapturedRequestEvent[]> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      const capture = JSON.parse(app.readFile('.pyric/last-session.json')) as {
        events?: CapturedRequestEvent[];
      };
      const reqs = (capture.events ?? []).filter(
        (event) => event.kind === 'request' && (event.service === undefined || event.service === 'firestore'),
      );
      const hasList = reqs.some((e) => e.method === 'list' && e.path === 'posts' && e.result === 'allow');
      const hasBatchAudit = reqs.some((e) => e.path === 'batchAudit/a1' && e.result === 'allow');
      const deniedDocs = new Set(reqs.filter((e) => e.result === 'deny').map((e) => e.path));
      if (
        hasList &&
        hasBatchAudit &&
        deniedDocs.has('docs/replace') &&
        deniedDocs.has('docs/inc') &&
        deniedDocs.has('docs/dot') &&
        deniedDocs.has('docs/merge') &&
        deniedDocs.has('docs/plain')
      ) {
        return reqs;
      }
    } catch {
      // Wait for host capture flush.
    }
    if (Date.now() > deadline) {
      throw new Error('.pyric/last-session.json did not record all expected Firestore events within 15s');
    }
    await sleep(250);
  }
}

export default scenario(async (app) => {
  const host = await app.step('start the hosted dev server', () => app.devServer());

  const page = await app.step('open the page and sign in', async () => {
    const page = await app.page(host.url);
    await page.waitForFunction(() => 'repro' in window);
    await page.evaluate(() => repro.signIn());
    return page;
  });

  await app.step('run the recorded Firestore writes, batch getAfter, and list query', async () => {
    const res = await page.evaluate(() => repro.runSession());
    for (const [name, code] of Object.entries(res.denials)) {
      assert.match(code, /permission-denied/i, `expected ${name} to be denied, got ${code}`);
    }
    assert.equal(res.postCount, 1);
  });

  await app.step('the host capture records requestTime and writeMode on Firestore requests', async () => {
    const reqs = await waitForCapture(app);
    for (const req of reqs) {
      assert.equal(typeof req.request?.requestTime, 'string', `missing requestTime on ${req.method} ${req.path}`);
      if (req.method !== 'get' && req.method !== 'list') {
        assert.ok(req.request?.writeMode, `missing writeMode on ${req.method} ${req.path}`);
      }
    }
  });

  await app.step('pyric verify replays cleanly under unchanged rules without false now-denied', async () => {
    const output = await pyric(app, ['verify']);
    assert.match(output, /all selected services replay cleanly/, output);
    assert.doesNotMatch(output, /now-denied|now-allowed|unsupported|older recording/, output);
  });

  await app.step('candidate rules permitting the four RPL-1 writes and plain control report all five as now-allowed', async () => {
    app.writeFile(
      'relaxed.rules',
      [
        "rules_version = '2';",
        'service cloud.firestore {',
        '  match /databases/{database}/documents {',
        '    match /docs/{id} {',
        '      allow create: if request.auth != null',
        '        && request.resource.data.owner == request.auth.uid',
        '        && request.resource.data.createdAt == request.time;',
        '      allow update: if request.auth != null',
        '        && resource.data.owner == request.auth.uid',
        '        && request.resource.data.owner == resource.data.owner',
        '        && (',
        "          request.resource.data.stage == 'open'",
        "          || (id == 'replace' && request.resource.data.stage == 'closed' && !('secret' in request.resource.data))",
        "          || (id == 'inc' && request.resource.data.stage == 'closed' && request.resource.data.count == 7)",
        "          || (id == 'dot' && request.resource.data.stage == 'closed' && request.resource.data.nested.keep == 1 && request.resource.data.nested.label == 'v2')",
        "          || (id == 'merge' && request.resource.data.stage == 'closed' && request.resource.data.nested.keep == 1 && request.resource.data.nested.label == 'v2')",
        "          || (id == 'plain' && request.resource.data.stage == 'closed')",
        '        );',
        '    }',
        '    match /batchItems/{id} {',
        '      allow create, update: if request.auth != null',
        '        && request.resource.data.updatedAt == request.time;',
        '    }',
        '    match /batchAudit/{id} {',
        '      allow create, update: if request.auth != null',
        '        && getAfter(/databases/$(database)/documents/batchItems/b1).data.updatedAt == request.time;',
        '    }',
        '    match /posts/{id} {',
        '      allow create: if request.auth != null;',
        "      allow list: if resource.data.visibility == 'public';",
        '    }',
        '  }',
        '}',
        '',
      ].join('\n'),
    );
    const output = await pyricFails(app, ['verify', '--rules', 'firestore=relaxed.rules'], 1);
    assert.match(output, /\[firestore\] now-allowed: update docs\/replace/, output);
    assert.match(output, /\[firestore\] now-allowed: update docs\/inc/, output);
    assert.match(output, /\[firestore\] now-allowed: update docs\/dot/, output);
    assert.match(output, /\[firestore\] now-allowed: update docs\/merge/, output);
    assert.match(output, /\[firestore\] now-allowed: update docs\/plain/, output);
    assert.doesNotMatch(output, /now-denied|unsupported/, output);
  });

  await app.step('candidate rules making the list query unprovable report unsupported rather than now-denied', async () => {
    const tightened = app
      .readFile('firestore.rules')
      .replace(
        "allow list: if resource.data.visibility == 'public';",
        "allow list: if resource.data.visibility == 'public' && resource.data.tenantId == 'acme';",
      );
    app.writeFile('unprovable-list.rules', tightened);
    const output = await pyricFails(app, ['verify', '--rules', 'firestore=unprovable-list.rules'], 1);
    assert.match(output, /\[firestore\] unsupported: list posts:/, output);
    assert.match(output, /tenantId/, output);
    assert.doesNotMatch(output, /now-denied: list posts/, output);
  });

  await app.step('older recordings lacking requestTime/writeMode emit the fallback notice once per run', async () => {
    const capture = JSON.parse(app.readFile('.pyric/last-session.json')) as {
      events: CapturedRequestEvent[];
    };
    for (const event of capture.events) {
      if (event.kind === 'request' && event.request) {
        if (typeof event.request.requestTime === 'string') {
          event.at = Date.parse(event.request.requestTime);
        }
        delete event.request.requestTime;
        delete event.request.writeMode;
      }
    }
    app.writeFile('legacy-session.json', JSON.stringify(capture));
    const output = await pyric(app, ['verify', 'legacy-session.json']);
    assert.match(output, /all selected services replay cleanly/, output);
    const noteMatches = output.match(/older recording/g) ?? [];
    assert.equal(noteMatches.length, 1, output);
  });
});
