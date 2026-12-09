/**
 * RTDB writes, priorities, and push-ID generation over the worker port.
 *
 * `push()` hands its caller a reference before the write lands, so the key is
 * minted here rather than by the host. The first eight characters of a key
 * encode the instant it was minted at, and that instant is the sandbox's, read
 * from the clock mirror, so a key minted under a pinned clock sorts where the
 * pin says rather than where the wall clock does.
 */
import { runSdkWrite } from 'pyric/sandbox/internal';
import { validateUpdatePaths, validateWritablePath } from 'pyric/database/internal';
import { beginWorkerDatabaseActivity } from './sdk-activity.js';
import { sandboxNow } from './clock.js';
import { nextId } from './core.js';
import { validateRtdbPriority, validateRtdbUpdateValues, validateRtdbValue } from './rtdb-value-validation.js';
import type { RtdbRefHandle } from './handles.js';
import { abortWorkerColdTransactionsOnWrite, markWorkerPathsWarm } from './rtdb-client-cache.js';
import {
  enqueueWorkerOfflineSet,
  enqueueWorkerOfflineSetPriority,
  enqueueWorkerOfflineUpdate,
  isWorkerInstanceOffline,
} from './rtdb-offline-state.js';
import {
  sendWorkerOnlineSet,
  sendWorkerOnlineSetPriority,
  sendWorkerOnlineUpdate,
} from './rtdb-server-mirror.js';
import { afterActiveRtdbTransactions, makeRtdbRef, normalizeRtdbPath, rtdbRpc } from './rtdb-references.js';

const RTDB_PUSH_CHARS = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz';
let lastRtdbPushTime = 0;
const lastRtdbRandChars: number[] = new Array(12).fill(0);

function generateRtdbPushId(now: number): string {
  const duplicateTime = now === lastRtdbPushTime;
  lastRtdbPushTime = now;
  const timestampChars: string[] = new Array(8);
  let timestamp = now;
  for (let i = 7; i >= 0; i--) {
    timestampChars[i] = RTDB_PUSH_CHARS.charAt(timestamp % 64);
    timestamp = Math.floor(timestamp / 64);
  }
  if (timestamp !== 0) throw new Error('RTDB push-id: timestamp overflow.');
  if (!duplicateTime) {
    for (let i = 0; i < 12; i++) lastRtdbRandChars[i] = Math.floor(Math.random() * 64);
  } else {
    let i: number;
    for (i = 11; i >= 0 && lastRtdbRandChars[i] === 63; i--) lastRtdbRandChars[i] = 0;
    if (i < 0) {
      for (let j = 0; j < 12; j++) lastRtdbRandChars[j] = Math.floor(Math.random() * 64);
    } else {
      lastRtdbRandChars[i] = (lastRtdbRandChars[i] ?? 0) + 1;
    }
  }
  return timestampChars.join('') + lastRtdbRandChars.map((n) => RTDB_PUSH_CHARS.charAt(n)).join('');
}

export function rtdbSet(ref: RtdbRefHandle, value: unknown): Promise<void> {
  validateWritablePath('set', ref.path);
  validateRtdbValue('set', value, ref.path);
  abortWorkerColdTransactionsOnWrite(ref, [ref.path]);
  markWorkerPathsWarm(ref, [ref.path]);
  const send = () =>
    afterActiveRtdbTransactions(ref, [ref.path], async () => {
      await rtdbRpc(ref, { t: 'op', id: nextId(), method: 'rtdb.set', path: ref.path, value });
    });
  const run = () => {
    if (isWorkerInstanceOffline(ref)) {
      return enqueueWorkerOfflineSet(ref, ref.path, value, null, false, send);
    }
    return sendWorkerOnlineSet(ref, ref.path, value, null, false, send);
  };
  return runSdkWrite(beginWorkerDatabaseActivity(ref, 'set', 'operation'), run);
}

export function rtdbSetPriority(ref: RtdbRefHandle, priority: string | number | null): Promise<void> {
  validateWritablePath('setPriority', ref.path);
  validateRtdbPriority('setPriority', priority);
  abortWorkerColdTransactionsOnWrite(ref, [ref.path]);
  markWorkerPathsWarm(ref, [ref.path]);
  const send = () =>
    afterActiveRtdbTransactions(ref, [ref.path], async () => {
      await rtdbRpc(ref, { t: 'op', id: nextId(), method: 'rtdb.setPriority', path: ref.path, priority });
    });
  const run = () => {
    if (isWorkerInstanceOffline(ref)) {
      return enqueueWorkerOfflineSetPriority(ref, ref.path, priority, send);
    }
    return sendWorkerOnlineSetPriority(ref, ref.path, priority, send);
  };
  return runSdkWrite(beginWorkerDatabaseActivity(ref, 'setPriority', 'operation'), run);
}

export function rtdbSetWithPriority(
  ref: RtdbRefHandle,
  value: unknown,
  priority: string | number | null,
): Promise<void> {
  validateWritablePath('setWithPriority', ref.path);
  validateRtdbValue('setWithPriority', value, ref.path);
  validateRtdbPriority('setWithPriority', priority);
  abortWorkerColdTransactionsOnWrite(ref, [ref.path]);
  markWorkerPathsWarm(ref, [ref.path]);
  const send = () =>
    afterActiveRtdbTransactions(ref, [ref.path], async () => {
      await rtdbRpc(ref, {
        t: 'op', id: nextId(), method: 'rtdb.setWithPriority', path: ref.path, value, priority,
      });
    });
  const run = () => {
    if (isWorkerInstanceOffline(ref)) {
      return enqueueWorkerOfflineSet(ref, ref.path, value, priority, true, send);
    }
    return sendWorkerOnlineSet(ref, ref.path, value, priority, true, send);
  };
  return runSdkWrite(beginWorkerDatabaseActivity(ref, 'setWithPriority', 'operation'), run);
}

function updateEntryTargetPath(basePath: string, key: string): string {
  const segs = normalizeRtdbPath(`${basePath}/${key}`).split('/').filter(Boolean);
  if (segs.at(-1) === '.priority') {
    return normalizeRtdbPath(`/${segs.slice(0, -1).join('/')}`);
  }
  return normalizeRtdbPath(`/${segs.join('/')}`);
}

export function rtdbUpdate(ref: RtdbRefHandle, values: Record<string, unknown>): Promise<void> {
  validateRtdbUpdateValues('update', values, ref.path);
  validateUpdatePaths(values);
  const keys = Object.keys(values);
  const targetPaths = keys.map((key) => updateEntryTargetPath(ref.path, key));
  if (targetPaths.length > 0) {
    abortWorkerColdTransactionsOnWrite(ref, targetPaths);
    markWorkerPathsWarm(ref, targetPaths);
  }
  const send = () =>
    afterActiveRtdbTransactions(ref, targetPaths, async () => {
      await rtdbRpc(ref, { t: 'op', id: nextId(), method: 'rtdb.update', path: ref.path, values });
    });
  const run = () => {
    if (isWorkerInstanceOffline(ref)) {
      return enqueueWorkerOfflineUpdate(ref, ref.path, values, send);
    }
    return sendWorkerOnlineUpdate(ref, ref.path, values, send);
  };
  return runSdkWrite(beginWorkerDatabaseActivity(ref, 'update', 'operation'), run);
}

export function rtdbRemove(ref: RtdbRefHandle): Promise<void> {
  validateWritablePath('remove', ref.path);
  abortWorkerColdTransactionsOnWrite(ref, [ref.path]);
  markWorkerPathsWarm(ref, [ref.path]);
  const send = () =>
    afterActiveRtdbTransactions(ref, [ref.path], async () => {
      await rtdbRpc(ref, { t: 'op', id: nextId(), method: 'rtdb.remove', path: ref.path });
    });
  const run = () => {
    if (isWorkerInstanceOffline(ref)) {
      return enqueueWorkerOfflineSet(ref, ref.path, null, null, false, send);
    }
    return sendWorkerOnlineSet(ref, ref.path, null, null, false, send);
  };
  return runSdkWrite(beginWorkerDatabaseActivity(ref, 'remove', 'operation'), run);
}

export function rtdbPush(
  ref: RtdbRefHandle,
  value?: unknown,
): RtdbRefHandle & PromiseLike<RtdbRefHandle> {
  validateWritablePath('push', ref.path);
  validateRtdbValue('push', value, ref.path, true);
  const key = generateRtdbPushId(sandboxNow());
  const pushed = makeRtdbRef(ref.port, `${ref.path}/${key}`, ref.instance);
  const settledRef = makeRtdbRef(ref.port, pushed.path, ref.instance);
  let promise: Promise<RtdbRefHandle>;
  if (value === undefined) {
    promise = Promise.resolve(settledRef);
  } else {
    validateRtdbValue('set', value, pushed.path);
    abortWorkerColdTransactionsOnWrite(ref, [pushed.path]);
    markWorkerPathsWarm(ref, [pushed.path]);
    const send = () =>
      afterActiveRtdbTransactions(ref, [pushed.path], async () => {
        await rtdbRpc(ref, { t: 'op', id: nextId(), method: 'rtdb.push', path: ref.path, key, value });
      });
    const run = async () => {
      if (isWorkerInstanceOffline(ref)) {
        await enqueueWorkerOfflineSet(ref, pushed.path, value, null, false, send);
      } else {
        await sendWorkerOnlineSet(ref, pushed.path, value, null, false, send);
      }
      return settledRef;
    };
    promise = runSdkWrite(beginWorkerDatabaseActivity(pushed, 'push', 'operation'), run);
  }
  return Object.assign(pushed, {
    then: promise.then.bind(promise),
    catch: promise.catch.bind(promise),
  });
}
