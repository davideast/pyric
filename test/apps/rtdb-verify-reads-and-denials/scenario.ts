// A page writes, reads once, and listens to its own profile on the Node host,
// and the rules deny its write to another user's profile. The installed
// `pyric verify` then replays the session the host captured: clean under the
// rules it ran with, `now-allowed` for the denied write under rules that open
// it, and `now-denied` for the read and the listener under rules that drop
// `.read`. Before this, RTDB verify checked only allowed writes and query
// reads, so loosened rules and lost reads passed. The page also registers an
// `onDisconnect` and is denied a multi-path update: verify decides the
// registration as of when it was made, and the update as one request with
// both of its paths.
import assert from 'node:assert/strict';
import { scenario, sleep, type App, type AppProcess } from '../driver.ts';

interface Repro {
  signIn(): Promise<string>;
  useOwnProfile(): Promise<void>;
  writeOtherProfile(): Promise<string>;
  registerPresence(): Promise<void>;
  updateBothProfiles(): Promise<string>;
}
declare const repro: Repro;

/**
 * What the host appends to the first user-initiated rules reload of a captured
 * session, and to no later one. The text is `createVerifyHint` in
 * packages/cli/src/serve/verify-hint.ts.
 */
const VERIFY_HINT = '(run `npx pyric verify` to replay the captured session against these rules)';

/** A whole `rtdb rules reloaded` line, its rules hash, and the output offset just past it. */
interface Reload { line: string; hash: string; end: number }

const RELOAD_LINE = /rtdb rules reloaded for \S+ \(([0-9a-f]+)\)[^\n]*\n/;

function hintCount(output: string): number {
  return output.split(VERIFY_HINT).length - 1;
}

function reloadLines(output: string): string {
  return output.split('\n').filter((line) => line.includes('rules reloaded')).join('\n');
}

/**
 * Wait for the first whole reload line after `since` whose hash differs from
 * `previous`, so a second reload of an earlier write never stands in for the
 * reload of the write that came after it.
 */
async function nextReload(server: AppProcess, since: number, previous: string | undefined): Promise<Reload> {
  let from = since;
  for (;;) {
    const match = await server.waitForLog(RELOAD_LINE, { since: from });
    const end = from + (match.index ?? 0) + match[0].length;
    const isNewRules = match[1] !== previous;
    if (isNewRules) return { line: match[0].trimEnd(), hash: match[1] ?? '', end };
    from = end;
  }
}

/** Run the installed `pyric` command from the app directory and return what it printed. */
async function pyric(app: App, args: string[]): Promise<string> {
  const { output } = await app.serverScript('pyric.mjs', args);
  return output;
}

/** Run `pyric` expecting it to fail with `code`, and return what it printed. */
async function pyricFails(app: App, args: string[], code: number): Promise<string> {
  let output: string | undefined;
  await assert.rejects(pyric(app, args), (error: Error) => {
    assert.match(error.message, new RegExp(`exited with code ${code}`), error.message);
    output = error.message;
    return true;
  });
  return output ?? '';
}

interface CapturedEvent { kind?: string; service?: string; method?: string; result?: string; path?: string }

/** Wait until the host's capture holds the session's listener attach and its denied write. */
async function waitForCapture(app: App): Promise<void> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    let events: CapturedEvent[] = [];
    try {
      const capture = JSON.parse(app.readFile('.pyric/last-session.json')) as { events?: CapturedEvent[] };
      events = (capture.events ?? []).filter((event) => event.kind === 'operation' && event.service === 'rtdb');
    } catch {
      // The host has not written the capture yet.
    }
    const listened = events.some((event) => event.method === 'listen' && event.result === 'allow');
    const denied = events.some((event) => event.method === 'set' && event.result === 'deny');
    const registered = events.some((event) => event.method === 'onDisconnect.set' && event.result === 'allow');
    const updateDenied = events.some((event) => event.method === 'update' && event.result === 'deny');
    if (listened && denied && registered && updateDenied) return;
    if (Date.now() > deadline) throw new Error('.pyric/last-session.json has no allowed listen, denied set, onDisconnect.set and denied update after 15s');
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

  await app.step('the page writes, reads, and listens to its own profile', () =>
    page.evaluate(() => repro.useOwnProfile()));

  await app.step('the rules deny the page a write to another profile', async () => {
    assert.match(await page.evaluate(() => repro.writeOtherProfile()), /PERMISSION_DENIED|permission/i);
  });

  await app.step('the page registers its presence onDisconnect', () => page.evaluate(() => repro.registerPresence()));

  await app.step('the rules deny an update to its own and another profile as one request', async () => {
    assert.match(await page.evaluate(() => repro.updateBothProfiles()), /PERMISSION_DENIED|permission/i);
  });

  await app.step('the host captures the listener, the registration, and the denials', () => waitForCapture(app));

  await app.step('the host records the registration exactly once', () => {
    const capture = JSON.parse(app.readFile('.pyric/last-session.json')) as { events?: CapturedEvent[] };
    const registrations = (capture.events ?? []).filter((event) => event.kind === 'operation' && event.method === 'onDisconnect.set');
    assert.equal(registrations.length, 1, JSON.stringify(registrations));
  });

  await app.step('pyric verify replays cleanly under the rules the session ran with', async () => {
    const output = await pyric(app, ['verify']);
    assert.match(output, /all selected services replay cleanly/, output);
    assert.doesNotMatch(output, /now-allowed|now-denied|state-drift/, output);
  });

  await app.step('rules that open every write report the denied write as now-allowed', async () => {
    app.writeFile('open.rules.json', JSON.stringify({ rules: { '.read': 'auth != null', '.write': true } }));
    const output = await pyricFails(app, ['verify', '--rules', 'rtdb=open.rules.json'], 1);
    assert.match(output, /\[rtdb\] now-allowed: set \/profiles\/someone-else\/name/, output);
    assert.match(output, /\[rtdb\] now-allowed: update \/profiles\/someone-else\/name/, output);
    assert.doesNotMatch(output, /now-denied/, output);
  });

  await app.step('rules that open the other profile but close its own keep the update denied, as one request', async () => {
    app.writeFile('other-open.rules.json', JSON.stringify({
      rules: {
        profiles: {
          'someone-else': { '.write': true },
          $uid: { '.read': 'auth != null && auth.uid === $uid', '.write': false },
        },
        presence: { $uid: { '.write': 'auth != null && auth.uid === $uid' } },
      },
    }));
    const output = await pyricFails(app, ['verify', '--rules', 'rtdb=other-open.rules.json'], 1);
    // The single-path write to the other profile is now allowed; the update is
    // not, because its path to the page's own profile is now denied.
    assert.match(output, /now-allowed: set \/profiles\/someone-else\/name/, output);
    assert.doesNotMatch(output, /now-allowed: update/, output);
  });

  await app.step('rules that lock presence report the onDisconnect registration as now-denied', async () => {
    app.writeFile('no-presence.rules.json', JSON.stringify({
      rules: {
        profiles: { $uid: { '.read': 'auth != null && auth.uid === $uid', '.write': 'auth != null && auth.uid === $uid' } },
        presence: { '.write': false },
      },
    }));
    const output = await pyricFails(app, ['verify', '--rules', 'rtdb=no-presence.rules.json'], 1);
    assert.match(output, /\[rtdb\] now-denied: onDisconnect\.set \/presence\//, output);
  });

  await app.step('rules that drop .read report the read and the listener as now-denied', async () => {
    app.writeFile('writes-only.rules.json', JSON.stringify({
      rules: { profiles: { $uid: { '.write': 'auth != null && auth.uid === $uid' } } },
    }));
    const output = await pyricFails(app, ['verify', '--rules', 'rtdb=writes-only.rules.json'], 1);
    assert.match(output, /\[rtdb\] now-denied: get \/profiles\//, output);
    assert.match(output, /\[rtdb\] now-denied: listen \/profiles\//, output);
    assert.doesNotMatch(output, /now-allowed/, output);
  });

  await app.step('pyric serve denials suggests verify', async () => {
    const output = await pyric(app, ['serve', 'denials']);
    assert.match(output, /Tip: After changing rules, run `pyric verify`/, output);
  });

  await app.step('pyric rules simulate refuses written data with invalid keys as UNSUPPORTED (#1262)', async () => {
    app.writeFile(
      'invalid-write-cases.json',
      JSON.stringify([
        { operation: 'write', path: '/profiles/alice', uid: 'alice', data: { 'a.b': 1 } },
      ]),
    );
    const output = await pyricFails(
      app,
      [
        'rules',
        'simulate',
        '--service',
        'database',
        '--rules-file',
        'open.rules.json',
        '--cases-file',
        'invalid-write-cases.json',
      ],
      2,
    );
    assert.match(output, /UNSUPPORTED/, output);
    assert.match(output, /set failed: value argument  contains an invalid key \(a\.b\) in property 'profiles\.alice'/, output);
    assert.doesNotMatch(output, /"decision": "ALLOW"/, output);
  });

  let generatedReload: Reload | undefined;
  await app.step('pyric database rules generate suggests verify, and the host reloads what it wrote', async () => {
    const mark = host.process.mark();
    assert.equal(hintCount(host.process.output), 0, `a rules reload before this step printed the verify hint:\n${reloadLines(host.process.output)}`);
    app.writeFile('database.rules.mjs', `export default { toJSON: () => ({ rules: { '.read': true } }) };`);
    const output = await pyric(app, ['database', 'rules', 'generate', '--config', 'database.rules.mjs']);
    assert.match(output, /Test before deploy: npx pyric verify --service rtdb/, output);
    // generate writes database.rules.json and stamps .pyric/generated-rules-stamp.json,
    // so this tool-generated reload does not spend the user's verify hint (#1259).
    const reload = await nextReload(host.process, mark, undefined);
    assert.ok(!reload.line.includes(VERIFY_HINT), `a generated reload spent the verify hint: ${reload.line}`);
    generatedReload = reload;
  });

  await app.step('hot-reloading rules prints the verify hint on the first user edit and not again', async () => {
    const markFirst = host.process.mark();
    app.writeFile('database.rules.json', JSON.stringify({ rules: { '.read': true, '.write': true } }));
    const firstUserReload = await nextReload(host.process, markFirst, generatedReload?.hash);
    assert.ok(
      firstUserReload.line.includes(VERIFY_HINT),
      `the first user reload has no verify hint (has verify-hint.ts changed?): ${firstUserReload.line}`,
    );

    const markSecond = host.process.mark();
    app.writeFile('database.rules.json', JSON.stringify({ rules: { '.read': false, '.write': false } }));
    const secondUserReload = await nextReload(host.process, markSecond, firstUserReload.hash);
    assert.ok(!secondUserReload.line.includes(VERIFY_HINT), `a later reload repeated the verify hint: ${secondUserReload.line}`);

    const later = host.process.output.slice(firstUserReload.end);
    assert.equal(hintCount(later), 0, `the verify hint was printed again:\n${reloadLines(later)}`);
    assert.equal(hintCount(host.process.output), 1, `expected exactly one verify hint across the session:\n${reloadLines(host.process.output)}`);
  });
});
