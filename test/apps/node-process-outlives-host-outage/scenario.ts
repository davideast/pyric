// A long-running Node server process outlives its hosted dev server stopping
// for longer than the 10-second hold deadline and starting again on the same
// port (#1312, registry rows rtdb-modular#HD1 and #HD2).
//
// `server.mjs` runs under `node --import @pyric/cli/register` with
// `PYRIC_SANDBOX=remote`, issuing writes every 100 ms on both `firebase-admin`
// RTDB and the client Firestore SDK while holding an Admin `commands` listener.
// While the writers run, the scenario stops the dev server (`host.process.stop`),
// verifies post-drop writes fail once with `unavailable` ("was not sent") within
// 10 to 15 seconds, restarts the dev server on the same port, verifies both
// SDKs reconnect and the `commands` listener receives `'ping'`, checks that
// every issued call settles with 0 pending calls, and reconciles resolved,
// unsent, and in-flight writes against the host's stored ticks.
import assert from 'node:assert/strict';
import { scenario, sleep, type App, type AppProcess } from '../driver.ts';

type SdkName = 'admin-rtdb' | 'client-firestore';

interface IssuedCall {
  sdk: SdkName;
  n: number;
  issuedAt: number;
}

interface Outcome {
  sdk: SdkName;
  n: number;
  issuedAt: number;
  settledAt: number;
  ok: boolean;
  code?: string | null;
  message?: string;
}

interface StoredTicks {
  rtdb: number[];
  firestore: number[];
}

const MAX_TICKS = 1200;
const INITIAL_OK_PER_SDK = 20;
const OUTAGE_FAILURES_PER_SDK = 6;
const RECONNECTED_OK_PER_SDK = 3;
const SDKS: readonly SdkName[] = ['admin-rtdb', 'client-firestore'];

function parseLines<T>(output: string, prefix: string): T[] {
  const results: T[] = [];
  const pattern = new RegExp(`^${prefix} (.*)$`, 'gm');
  for (const match of output.matchAll(pattern)) {
    const payload = match[1];
    if (payload !== undefined) results.push(JSON.parse(payload) as T);
  }
  return results;
}

function issuedOf(proc: AppProcess): IssuedCall[] {
  return parseLines<IssuedCall>(proc.output, 'issued');
}

function outcomesOf(proc: AppProcess): Outcome[] {
  return parseLines<Outcome>(proc.output, 'outcome');
}

function isWasNotSent(outcome: Outcome): boolean {
  return !outcome.ok && outcome.code === 'unavailable' && typeof outcome.message === 'string' && outcome.message.includes('was not sent');
}

function isConnectionLost(outcome: Outcome): boolean {
  return (
    !outcome.ok
    && outcome.code === 'unavailable'
    && typeof outcome.message === 'string'
    && outcome.message.includes('Requests already sent may have completed')
  );
}

async function waitUntil(
  proc: AppProcess,
  description: string,
  predicate: () => boolean,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    assert.ok(proc.running, `server exited before ${description}:\n${proc.output}`);
    assert.ok(Date.now() < deadline, `timed out waiting for ${description} within ${timeoutMs / 1000}s:\n${proc.output}`);
    await sleep(100);
  }
}

async function waitForExit(exited: Promise<number | null>, timeoutMs: number): Promise<number | null | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  try {
    return await Promise.race([exited, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function readStoredTicks(app: App, url: string): Promise<StoredTicks> {
  const { output } = await app.serverScript('command.mjs', ['read-ticks'], { env: { PYRIC_SANDBOX: `remote:${url}` } });
  const match = output.match(/^ticks (.*)$/m);
  assert.ok(match?.[1] !== undefined, `command.mjs read-ticks printed no ticks:\n${output}`);
  return JSON.parse(match[1]) as StoredTicks;
}

function keyOf(sdk: SdkName, n: number): string {
  return `${sdk}:${n}`;
}

export default scenario(async (app) => {
  const host = await app.step('start the hosted dev server on a free port', () => app.devServer());
  const remoteEnv = { PYRIC_SANDBOX: `remote:${host.url}` };

  const server = await app.step(`start server.mjs; ${INITIAL_OK_PER_SDK} writes resolve on each SDK`, async () => {
    const proc = app.serverProcess('server.mjs', [String(MAX_TICKS)], { env: remoteEnv });
    await waitUntil(
      proc,
      `${INITIAL_OK_PER_SDK} resolved writes on each SDK and initial commands listener`,
      () => {
        const outcomes = outcomesOf(proc);
        const commands = parseLines<{ val: unknown }>(proc.output, 'command');
        return commands.length > 0 && SDKS.every((sdk) => outcomes.filter((o) => o.sdk === sdk && o.ok).length >= INITIAL_OK_PER_SDK);
      },
      30_000,
    );
    return proc;
  });

  const { stopStartedAt, stoppedAt } = await app.step('stop the dev server while writers run with calls in flight', async () => {
    const before = Date.now();
    await host.process.stop();
    return { stopStartedAt: before, stoppedAt: Date.now() };
  });

  await app.step('server.mjs stays up and keeps issuing writes during the outage', async () => {
    await waitUntil(
      server,
      'continued writes after host stop',
      () => SDKS.every((sdk) => issuedOf(server).filter((c) => c.sdk === sdk && c.issuedAt > stoppedAt).length >= 5),
      15_000,
    );
    assert.ok(server.running, `server exited during outage:\n${server.output}`);
    assert.doesNotMatch(server.output, /unhandled rejection|uncaught exception/);
  });

  await app.step(`post-drop writes fail once with unavailable ("was not sent") within 10 to 15s (wait for 1 + ${OUTAGE_FAILURES_PER_SDK - 1} per SDK)`, async () => {
    await waitUntil(
      server,
      `${OUTAGE_FAILURES_PER_SDK} "was not sent" failures on each SDK`,
      () => SDKS.every((sdk) => outcomesOf(server).filter((o) => o.sdk === sdk && o.issuedAt > stoppedAt && isWasNotSent(o)).length >= OUTAGE_FAILURES_PER_SDK),
      35_000,
    );
  });

  const { restarted, restartedAt } = await app.step('restart the dev server on the same port; server.mjs reconnects without restart', async () => {
    const nextHost = await app.devServer({ port: host.port, name: 'dev server after the outage' });
    const afterRestart = Date.now();
    await waitUntil(
      server,
      `${RECONNECTED_OK_PER_SDK} resolved writes per SDK after host restart`,
      () => SDKS.every((sdk) => outcomesOf(server).filter((o) => o.sdk === sdk && o.issuedAt > afterRestart && o.ok).length >= RECONNECTED_OK_PER_SDK),
      30_000,
    );
    return { restarted: nextHost, restartedAt: afterRestart };
  });

  await app.step('a short firebase-admin process writes commands = "ping" and the restored listener reports it', async () => {
    const since = server.mark();
    await app.serverScript('command.mjs', ['ping'], { env: remoteEnv });
    await server.waitForLog(/^command \{"at":\d+,"val":"ping"\}$/m, { since, timeoutMs: 20_000 });
  });

  const exitCode = await app.step('stop server.mjs and wait for every issued call to settle with 0 pending calls', async () => {
    app.writeFile('server-stop', '');
    const code = await waitForExit(server.exited, 60_000);
    assert.notEqual(code, 'timeout', `server.mjs did not settle and exit within 60s (#1268 symptom):\n${server.output}`);
    return code;
  });

  const issued = issuedOf(server);
  const outcomes = outcomesOf(server);
  const stored = await app.step('read ticks back and verify resolved, unsent, and in-flight accounting', async () => {
    const ticks = await readStoredTicks(app, restarted.url);
    const storedBySdk: Record<SdkName, Set<number>> = {
      'admin-rtdb': new Set(ticks.rtdb),
      'client-firestore': new Set(ticks.firestore),
    };

    const byKey = new Map<string, Outcome[]>();
    for (const outcome of outcomes) {
      const k = keyOf(outcome.sdk, outcome.n);
      byKey.set(k, [...(byKey.get(k) ?? []), outcome]);
    }
    for (const call of issued) {
      const list = byKey.get(keyOf(call.sdk, call.n)) ?? [];
      assert.equal(list.length, 1, `call ${call.sdk} tick ${call.n} settled ${list.length} times (expected 1)`);
    }

    const postDropPreRestartFailures = outcomes.filter((o) => o.issuedAt > stoppedAt && o.issuedAt < restartedAt && !o.ok);
    assert.ok(postDropPreRestartFailures.length >= OUTAGE_FAILURES_PER_SDK * SDKS.length);
    for (const failure of postDropPreRestartFailures) {
      assert.equal(failure.code, 'unavailable', `unexpected error code for outage failure: ${JSON.stringify(failure)}`);
      assert.match(failure.message ?? '', /was not sent/, `unexpected error message for outage failure: ${JSON.stringify(failure)}`);
      const elapsed = failure.settledAt - failure.issuedAt;
      assert.ok(elapsed >= 9_900 && elapsed <= 15_500, `outage failure settled in ${elapsed} ms (expected 10-15s): ${JSON.stringify(failure)}`);
    }

    for (const outcome of outcomes) {
      const present = storedBySdk[outcome.sdk].has(outcome.n);
      if (outcome.ok) {
        assert.equal(present, true, `resolved write ${outcome.sdk} tick ${outcome.n} is missing from stored ticks`);
      } else if (isWasNotSent(outcome)) {
        assert.equal(present, false, `unsent write ${outcome.sdk} tick ${outcome.n} was unexpectedly stored`);
      }
    }

    const inFlight = outcomes.filter((o) => o.issuedAt <= stoppedAt && o.settledAt >= stopStartedAt);
    const inFlightSummary = inFlight.map((o) => ({
      sdk: o.sdk,
      n: o.n,
      ok: o.ok,
      code: o.code ?? null,
      fate: o.ok ? 'resolved' : isWasNotSent(o) ? 'unsent' : isConnectionLost(o) ? 'lost-in-flight' : 'other-error',
      stored: storedBySdk[o.sdk].has(o.n),
    }));
    console.log(`node-process-outlives-host-outage in-flight fates (${inFlightSummary.length}): ${JSON.stringify(inFlightSummary)}`);
    for (const entry of inFlightSummary) {
      if (entry.fate === 'resolved') {
        assert.equal(entry.stored, true, `in-flight resolved write must be stored: ${JSON.stringify(entry)}`);
      } else if (entry.fate === 'unsent') {
        assert.equal(entry.stored, false, `in-flight unsent write must be absent: ${JSON.stringify(entry)}`);
      } else if (entry.fate === 'lost-in-flight') {
        // ADR-0019 / firestore#HD1: RTDB writes in flight are re-sent and must
        // resolve; non-RTDB calls (like client-firestore) fail once with
        // CONNECTION_LOST, and the host may have applied them before closing.
        assert.equal(
          entry.sdk,
          'client-firestore',
          `RTDB write in flight must be re-sent instead of failing with CONNECTION_LOST: ${JSON.stringify(entry)}`,
        );
        assert.equal(entry.code, 'unavailable', `unexpected error code for lost-in-flight call: ${JSON.stringify(entry)}`);
      } else {
        assert.fail(`unexpected in-flight call fate: ${JSON.stringify(entry)}`);
      }
    }

    return ticks;
  });

  await app.step('server.mjs exited 0 with no unhandled rejection or uncaught exception', () => {
    assert.equal(exitCode, 0, server.output);
    assert.doesNotMatch(server.output, /unhandled rejection|uncaught exception/);
    assert.doesNotMatch(server.output, /^command-error /m);
    const doneMatch = server.output.match(/^server done (.*)$/m);
    assert.ok(doneMatch?.[1] !== undefined, `missing server done line:\n${server.output}`);
    const done = JSON.parse(doneMatch[1]) as { issued: number };
    assert.equal(issued.length, done.issued);
    assert.equal(outcomes.length, done.issued);
    assert.ok(stored.rtdb.length > 0 && stored.firestore.length > 0);
  });
});
