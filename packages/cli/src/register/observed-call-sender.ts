/**
 * Sends an observed call (`ObservedCall` in `pyric/sandbox`) from a Node
 * process to the Node host, as the `observe` frame, on one hosted connection
 * of its own. The host stamps the caller from that connection, a Node
 * process, so the row reads "Node process".
 *
 * The live rows' observer module imports this, by the file URL the
 * register gives it (`supplied-entry.ts`), and the register imports it the
 * same way when the process first leaves something unobserved, to send its
 * unobserved lists (`unobserved-forward.ts`) on the same connection. The connection finds the host as the Node client does
 * (`./client/bootstrap.ts`): `PYRIC_SANDBOX=remote:<url>`, or the host
 * `.pyric/serve.json` names. It opens at the first observed call.
 *
 * It ends the connection as the process exits (`./node-client.ts`), so the
 * host detaches the listeners the process reported at once, and each frame
 * names the process's project root and entry script by a hashed label, so the
 * host can detach an earlier run's listeners when a restart connects again.
 * Each observed call also names the entry script, relative to the working
 * directory, which the host lists as the client's label.
 */
import './client/bootstrap.js';
import type { FirebaseApp } from 'pyric/app';
import type { ObservedCall } from 'pyric/sandbox';
import type { NodeUnobservedLists } from 'pyric/sandbox/internal';
import type { ObservedSessionDelta } from '../serve/observed-session/wire.js';
import { openWorkerDb } from '../serve/entries/worker-runtime.js';
import { nextId, rpc } from '../serve/worker/client/core.js';
import { createWorkerCrashlyticsTransport } from '../serve/worker/client/crashlytics.js';
import { createLiveCrashlyticsClient } from '../serve/worker/client/live-crashlytics.js';
import { disconnectClient } from '../serve/worker/client/disconnect.js';
import type { ClientDb } from '../serve/worker/client/handles.js';
import { liveProjectRoot } from './live-package.js';
import { endWithProcess, nodeClientLabel, nodeClientScript } from './node-client.js';

/** The rows' observer measures each resolved call with this, as the page's sender does. */
export { measureObservedUsage } from 'pyric/sandbox/internal';

/** The connection's name on the host; no app uses it. */
const CONNECTION_NAME = '[pyric-live]';

/** How long an exiting process waits for the host to acknowledge the end. */
const END_ACK_TIMEOUT_MS = 1_000;

let connection: ClientDb | undefined;
let endsWithProcess = false;
let label: string | undefined;
let script: { script?: string } | undefined;

/** End the open connection, if any; a later call opens a new one. */
function endConnection(): Promise<void> {
  const open = connection;
  connection = undefined;
  if (open === undefined) return Promise.resolve();
  return disconnectClient(open, { ackTimeoutMs: END_ACK_TIMEOUT_MS });
}

function openConnection(): ClientDb {
  if (!endsWithProcess) {
    endsWithProcess = true;
    endWithProcess(endConnection);
  }
  return openWorkerDb(CONNECTION_NAME);
}

function nodeClient(): string {
  const cwd = process.cwd();
  label ??= nodeClientLabel({ projectRoot: liveProjectRoot(process.env, cwd), cwd, entry: process.argv[1], execArgv: process.execArgv });
  return label;
}

/** The entry script field of each observe frame: absent when the process has none to name. */
function scriptField(): { script?: string } {
  if (script !== undefined) return script;
  const named = nodeClientScript({ cwd: process.cwd(), entry: process.argv[1], execArgv: process.execArgv });
  script = named === undefined ? {} : { script: named };
  return script;
}

/** Sends one observed call. Rejects when the process cannot reach the Node host. */
export async function sendObservedCall(
  call: ObservedCall,
  sessionData?: ObservedSessionDelta,
): Promise<void> {
  connection ??= openConnection();
  // An absent delta and an undefined one read the same on the host.
  await rpc(connection.port, { t: 'observe', id: nextId(), call, nodeClient: nodeClient(), ...scriptField(), sessionData });
}

/** Sends the process's unobserved lists, bounded. Rejects when the process cannot reach the Node host. */
export async function sendUnobservedLists(lists: NodeUnobservedLists): Promise<void> {
  connection ??= openConnection();
  await rpc(connection.port, { t: 'unobserved', id: nextId(), ...lists });
}

/**
 * Reports each attach and drop of the open connection to `listener`,
 * opening it if none is open; a connection opened later after an end is
 * not watched. Returns the stop.
 */
export function observeLiveHostConnection(listener: (connected: boolean) => void): () => void {
  connection ??= openConnection();
  return connection.port.observeConnection?.(listener) ?? (() => undefined);
}

/** Build the local live Crashlytics capture module bound to this Node process's host connection. */
export function liveCrashlyticsModule(getDefaultApp: () => FirebaseApp) {
  return createLiveCrashlyticsClient(getDefaultApp, (appId) => {
    connection ??= openConnection();
    return createWorkerCrashlyticsTransport(connection, appId);
  });
}
