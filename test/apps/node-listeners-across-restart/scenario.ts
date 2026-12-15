// A long-lived Node process keeps Admin RTDB, client RTDB, client Firestore,
// and `.info/connected` presence listeners open across a Vite dev server
// restart (#1311, registry rows rtdb-modular#HD1 and #HD2).
//
// Editing `vite.config.js` restarts the dev server on a new host generation,
// closing every socket to the old generation. The old generation runs the
// registered onDisconnect, and once the process reconnects to the new
// generation it sees `.info/connected` flip false then true, re-arms presence,
// keeps all three data listeners live without re-emitting stale snapshots, and
// runs the re-armed onDisconnect when stopped with SIGTERM.
import assert from 'node:assert/strict';
import { scenario, sleep, type App, type AppProcess, type DevServer } from '../driver.ts';

interface ListenerEvent {
  seq: number;
  at: number;
  type: string;
  val?: unknown;
  exists?: boolean;
  data?: { n?: unknown } | null;
  connected?: boolean;
  ok?: boolean;
  code?: string | null;
  message?: string;
}

function parseEvents(output: string): ListenerEvent[] {
  const events: ListenerEvent[] = [];
  for (const match of output.matchAll(/^event (.*)$/gm)) {
    const payload = match[1];
    if (payload === undefined) continue;
    events.push(JSON.parse(payload) as ListenerEvent);
  }
  return events;
}

function eventsSince(proc: AppProcess, since: number): ListenerEvent[] {
  return parseEvents(proc.output.slice(since));
}

async function untilEvents(
  proc: AppProcess,
  since: number,
  description: string,
  predicate: (events: ListenerEvent[]) => boolean,
  timeoutMs = 30_000,
): Promise<ListenerEvent[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const events = eventsSince(proc, since);
    if (predicate(events)) return events;
    assert.ok(proc.running, `listener exited before ${description}:\n${proc.output}`);
    assert.ok(Date.now() < deadline, `timed out waiting for ${description} within ${timeoutMs / 1000}s:\n${proc.output}`);
    await sleep(100);
  }
}

async function hostInstance(url: string): Promise<string> {
  const health = await (await fetch(`${url}/__pyric/health`)).json() as { instanceId?: string };
  assert.ok(health.instanceId, `/__pyric/health has no instanceId: ${JSON.stringify(health)}`);
  return health.instanceId;
}

async function readStatus(app: App, url: string): Promise<unknown> {
  const { output } = await app.serverScript('seed.mjs', ['status'], { env: { PYRIC_SANDBOX: `remote:${url}` } });
  const line = output.match(/^status (.*)$/m);
  assert.ok(line?.[1] !== undefined, `seed.mjs status printed no status:\n${output}`);
  return JSON.parse(line[1]);
}

async function untilStatus(app: App, url: string, expected: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    last = await readStatus(app, url);
    if (last === expected) return;
    assert.ok(Date.now() < deadline, `status/listener read ${JSON.stringify(last)}, not ${JSON.stringify(expected)}, within ${timeoutMs / 1000}s`);
    await sleep(200);
  }
}

async function restartByConfigEdit(app: App, host: DevServer): Promise<void> {
  const mark = host.process.mark();
  const config = app.readFile('vite.config.js');
  const edited = config.replace(
    'plugins: [pyric({ hosted: true })],',
    'plugins: [pyric({ hosted: true })],\n  server: { headers: { "x-config-revision": "2" } },',
  );
  assert.notEqual(edited, config, 'the edit did not apply to vite.config.js');
  app.writeFile('vite.config.js', edited);
  const [outcome] = await host.process.waitForLog(/server restarted|server restart failed/, { since: mark, timeoutMs: 60_000 });
  assert.equal(outcome, 'server restarted', `Vite reported: ${host.process.output.slice(mark).trim()}`);
}

function hasValue(events: readonly ListenerEvent[], type: string, val: unknown): boolean {
  return events.some((event) => event.type === type && event.val === val);
}

function hasFirestoreN(events: readonly ListenerEvent[], n: unknown): boolean {
  return events.some((event) => event.type === 'client.firestore' && event.exists === true && event.data?.n === n);
}

export default scenario(async (app) => {
  const host = await app.step('start the hosted dev server', () => app.devServer());
  const beforeGeneration = await hostInstance(host.url);
  const remoteEnv = { PYRIC_SANDBOX: `remote:${host.url}` };

  const listener = await app.step('start the listener process; .info/connected turns true and status/listener reads online', async () => {
    const proc = app.serverProcess('listener.mjs', [], { env: remoteEnv });
    await untilEvents(
      proc,
      0,
      'initial listeners and presence arming',
      (events) =>
        events.some((event) => event.type === 'info.connected' && event.connected === true)
        && events.some((event) => event.type === 'presence.armed' && event.ok === true)
        && events.some((event) => event.type === 'admin.rtdb')
        && events.some((event) => event.type === 'client.rtdb')
        && events.some((event) => event.type === 'client.firestore'),
    );
    await untilStatus(app, host.url, 'online');
    return proc;
  });

  await app.step('seed feed = 1 and feed/latest = { n: 1 }; each of the three listeners reports 1', async () => {
    const sinceSeed1 = listener.mark();
    await app.serverScript('seed.mjs', ['write', '1'], { env: remoteEnv });
    await untilEvents(
      listener,
      sinceSeed1,
      'all three listeners reporting 1',
      (events) =>
        hasValue(events, 'admin.rtdb', 1)
        && hasValue(events, 'client.rtdb', 1)
        && hasFirestoreN(events, 1),
    );
  });

  const beforeRestartMark = listener.mark();
  await app.step('edit vite.config.js; Vite restarts the server on a new host generation', async () => {
    await restartByConfigEdit(app, host);
    const afterGeneration = await hostInstance(host.url);
    assert.notEqual(afterGeneration, beforeGeneration, 'host generation did not change after Vite restart');
  });

  await app.step('listener reports .info/connected false then true, re-arms, and status/listener reads online on the new generation', async () => {
    const events = await untilEvents(
      listener,
      beforeRestartMark,
      '.info/connected false -> true and presence re-arm after restart',
      (list) => {
        const disconnectIndex = list.findIndex((event) => event.type === 'info.connected' && event.connected === false);
        if (disconnectIndex === -1) return false;
        const reconnectIndex = list.findIndex((event, index) => index > disconnectIndex && event.type === 'info.connected' && event.connected === true);
        if (reconnectIndex === -1) return false;
        return list.some((event, index) => index > reconnectIndex && event.type === 'presence.armed' && event.ok === true);
      },
    );
    const disconnectIndex = events.findIndex((event) => event.type === 'info.connected' && event.connected === false);
    const reconnectIndex = events.findIndex((event, index) => index > disconnectIndex && event.type === 'info.connected' && event.connected === true);
    assert.ok(disconnectIndex >= 0 && reconnectIndex > disconnectIndex, `expected false then true after restart:\n${listener.output}`);
    await untilStatus(app, host.url, 'online');
  });

  await app.step('seed feed = 2 and { n: 2 }; each listener reports 2 and none reports 1 a second time', async () => {
    await app.serverScript('seed.mjs', ['write', '2'], { env: remoteEnv });
    const events = await untilEvents(
      listener,
      beforeRestartMark,
      'all three listeners reporting 2 after restart',
      (list) =>
        hasValue(list, 'admin.rtdb', 2)
        && hasValue(list, 'client.rtdb', 2)
        && hasFirestoreN(list, 2),
    );
    assert.equal(hasValue(events, 'admin.rtdb', 1), false, `admin.rtdb re-emitted 1 after restart:\n${JSON.stringify(events)}`);
    assert.equal(hasValue(events, 'client.rtdb', 1), false, `client.rtdb re-emitted 1 after restart:\n${JSON.stringify(events)}`);
    assert.equal(hasFirestoreN(events, 1), false, `client.firestore re-emitted { n: 1 } after restart:\n${JSON.stringify(events)}`);
  });

  await app.step('stop the listener process with SIGTERM; status/listener reads offline', async () => {
    await listener.stop();
    assert.match(listener.output, /\[driver\] exited on SIGTERM/, listener.output);
    await untilStatus(app, host.url, 'offline');
  });

  await app.step('listener logged no unhandled rejection, uncaught exception, or listener errors', () => {
    assert.doesNotMatch(listener.output, /unhandled rejection|uncaught exception/);
    const errors = parseEvents(listener.output).filter((event) => event.type.endsWith('.error') || (event.type === 'presence.armed' && event.ok === false));
    assert.deepEqual(errors, []);
  });
});
