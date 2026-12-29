import { describe, expect, it } from 'bun:test';
import { initializeSandbox } from 'pyric/sandbox';
import {
  getAdminDatabase,
  ref,
  get,
  set,
  setWithPriority,
  query,
  orderByChild,
} from 'pyric/database';
import {
  BRIDGE_BACKLOG_CLOSE_MESSAGE,
  BRIDGE_FRAME_LIMIT_MESSAGE,
  BRIDGE_REQUEST_LIMIT_ERROR,
  MAX_OBSERVATION_FRAME_BYTES,
  MAX_PENDING_OBSERVATION_BYTES,
  encodeBridgeMessage,
  exceedsUtf8ByteLimit,
  formatByteLimitMiB,
  prepareObservationBridgeFrame,
} from '../../src/bridge/frame-output.js';
import {
  DOC_VALUE_ENCODING_CAPABILITY,
  MAX_BRIDGE_FRAME_BYTES,
  MAX_QUEUED_OPERATION_BYTES,
  RTDB_SNAPSHOT_ENCODING_CAPABILITY,
} from '../../src/bridge/protocol.js';
import {
  resolveConsumerRtdbEncoding,
  stampWorkerOpPayload,
  stampWorkerPortMessage,
  stampWorkerSubPayload,
} from '../../src/bridge/server/consumer-capabilities.js';
import { HOSTED_METHOD_BODY_LIMIT } from '../../src/serve/hosted/method-protocol.js';
import { rtdbSnapToWire } from '../../src/serve/worker/host/rtdb.js';
import { hydrateRtdbSnapshot, type RtdbWireSnapshot } from '../../src/serve/worker/client/rtdb-snapshots.js';
import type { RtdbRefHandle } from '../../src/serve/worker/client/handles.js';
import { RTDB_SNAPSHOT_ENCODING } from '../../src/serve/worker/protocol.js';
import { hydrateRemoteWireSnapshot } from '../../../pyric-admin/src/database/remote-listeners.js';
import { ChildWindowDiffer } from '../../../pyric-admin/src/database/child-diff.js';
import type { Reference } from '../../../pyric-admin/src/database/types.js';

function fakeClientRef(path: string): RtdbRefHandle {
  const clean = path.replace(/^\/+|\/+$/g, '');
  const parts = clean ? clean.split('/') : [];
  return {
    __rtdbRef: true,
    port: {} as RtdbRefHandle['port'],
    path: clean,
    key: parts.length > 0 ? parts[parts.length - 1]! : null,
    instance: undefined,
    toString: () => `https://demo-app-default-rtdb.firebaseio.com/${clean}`,
    toJSON: () => `https://demo-app-default-rtdb.firebaseio.com/${clean}`,
  } as unknown as RtdbRefHandle;
}

const fakeAdminRef = (path: string): Reference => ({ path } as unknown as Reference);

describe('bridge frame limits and dynamic messages', () => {
  it('derives error and backlog messages from the active byte constants', () => {
    const frameMiB = formatByteLimitMiB(MAX_BRIDGE_FRAME_BYTES);
    const backlogMiB = formatByteLimitMiB(MAX_QUEUED_OPERATION_BYTES);
    expect(MAX_BRIDGE_FRAME_BYTES).toBe(64 * 1024 * 1024);
    expect(HOSTED_METHOD_BODY_LIMIT).toBe(64 * 1024 * 1024);
    expect(MAX_QUEUED_OPERATION_BYTES).toBe(128 * 1024 * 1024);
    expect(MAX_PENDING_OBSERVATION_BYTES).toBe(16 * 1024 * 1024);
    expect(MAX_OBSERVATION_FRAME_BYTES).toBe(16 * 1024 * 1024);
    expect(BRIDGE_FRAME_LIMIT_MESSAGE).toContain(`Bridge response exceeds ${frameMiB} frame limit.`);
    expect(BRIDGE_FRAME_LIMIT_MESSAGE).toContain('bridge.maxFrameMiB');
    expect(BRIDGE_REQUEST_LIMIT_ERROR.message).toContain(`Bridge request exceeds ${frameMiB} frame limit.`);
    expect(BRIDGE_REQUEST_LIMIT_ERROR.message).toContain('bridge.maxFrameMiB');
    expect(BRIDGE_BACKLOG_CLOSE_MESSAGE).toContain(backlogMiB);
    expect(BRIDGE_BACKLOG_CLOSE_MESSAGE).toContain('bridge.maxFrameMiB');
    expect(Buffer.byteLength(BRIDGE_FRAME_LIMIT_MESSAGE)).toBeLessThanOrEqual(123);
    expect(Buffer.byteLength(BRIDGE_BACKLOG_CLOSE_MESSAGE)).toBeLessThanOrEqual(123);

    const encodedOver = encodeBridgeMessage({
      type: 'worker-res',
      id: 'big',
      ok: true,
      value: 'x'.repeat(MAX_BRIDGE_FRAME_BYTES),
    });
    expect(encodedOver).toBeDefined();
    expect(JSON.parse(encodedOver!)).toMatchObject({
      type: 'worker-res',
      id: 'big',
      ok: false,
      error: { code: 'resource-exhausted', message: BRIDGE_FRAME_LIMIT_MESSAGE },
    });
  });

  it('formats fractional MiB limits cleanly', () => {
    expect(formatByteLimitMiB(12 * 1024 * 1024)).toBe('12 MiB');
    expect(formatByteLimitMiB(1.5 * 1024 * 1024)).toBe('1.5 MiB');
  });

  it('checks UTF-8 byte limits across ASCII, multibyte, and surrogate pairs', () => {
    expect(exceedsUtf8ByteLimit('abcd', 4)).toBe(false);
    expect(exceedsUtf8ByteLimit('abcde', 4)).toBe(true);
    // 'é' is 2 UTF-8 bytes; '€' is 3 UTF-8 bytes; '😀' is 2 UTF-16 code units / 4 UTF-8 bytes.
    expect(exceedsUtf8ByteLimit('éé', 4)).toBe(false);
    expect(exceedsUtf8ByteLimit('ééa', 4)).toBe(true);
    expect(exceedsUtf8ByteLimit('€', 3)).toBe(false);
    expect(exceedsUtf8ByteLimit('€', 2)).toBe(true);
    expect(exceedsUtf8ByteLimit('😀', 4)).toBe(false);
    expect(exceedsUtf8ByteLimit('😀', 3)).toBe(true);
  });

  it('strips observation samples before evicting batches between observation and bridge frame limits', () => {
    const oversizedSample = 's'.repeat(MAX_OBSERVATION_FRAME_BYTES + 1024);
    const prepared = prepareObservationBridgeFrame({
      type: 'worker-message-result',
      clientSessionId: 'c1',
      message: {
        t: 'event',
        subId: 'obs-1',
        events: [
          {
            kind: 'snapshot_delivery',
            id: 'ev-1',
            at: 1,
            service: 'rtdb',
            path: '/items/large',
            sample: oversizedSample,
          } as never,
        ],
      },
    });
    expect(prepared?.kind).toBe('batch');
    if (prepared?.kind === 'batch') {
      expect(prepared.bytes).toBeLessThanOrEqual(MAX_OBSERVATION_FRAME_BYTES);
      expect(prepared.payload).not.toContain('ssssss');
    }
  });
});

describe('RTDB snapshot capability negotiation', () => {
  it('defaults to legacy and opts into pyric/rtdb-snapshot/2 when advertised', () => {
    expect(resolveConsumerRtdbEncoding(undefined)).toBe('legacy');
    expect(resolveConsumerRtdbEncoding([DOC_VALUE_ENCODING_CAPABILITY])).toBe('legacy');
    expect(resolveConsumerRtdbEncoding([RTDB_SNAPSHOT_ENCODING_CAPABILITY])).toBe(RTDB_SNAPSHOT_ENCODING);

    const op = stampWorkerOpPayload(
      { method: 'rtdb.get', instance: undefined, path: '/items' },
      'legacy',
      RTDB_SNAPSHOT_ENCODING,
    );
    expect(op.rtdbSnapshotEncoding).toBe(RTDB_SNAPSHOT_ENCODING);

    const sub = stampWorkerSubPayload(
      { target: { service: 'rtdb', instance: undefined, path: '/items' } },
      'legacy',
      RTDB_SNAPSHOT_ENCODING,
    );
    expect(sub.rtdbSnapshotEncoding).toBe(RTDB_SNAPSHOT_ENCODING);

    const portSub = stampWorkerPortMessage(
      { t: 'sub', subId: 's1', target: { service: 'rtdb', instance: undefined, path: '/items' } },
      {
        docValueEncoding: 'legacy',
        rtdbSnapshotEncoding: RTDB_SNAPSHOT_ENCODING,
        attachedFromPriorHost: false,
        verifiedCurrentHost: true,
      },
    );
    expect('rtdbSnapshotEncoding' in portSub ? portSub.rtdbSnapshotEncoding : undefined).toBe(RTDB_SNAPSHOT_ENCODING);
  });
});

describe('rtdbSnapToWire compact encoding and hydration', () => {
  it('avoids 4x duplication on priority-free objects while preserving legacy shape by default', async () => {
    const sandbox = initializeSandbox();
    const db = getAdminDatabase(sandbox as never);
    const chunkA = 'a'.repeat(50_000);
    const chunkB = 'b'.repeat(50_000);
    await set(ref(db, 'items/big'), { a: chunkA, b: chunkB });
    const snap = await get(ref(db, 'items/big'));

    const legacy = rtdbSnapToWire(snap);
    const compact = rtdbSnapToWire(snap, RTDB_SNAPSHOT_ENCODING) as RtdbWireSnapshot;
    const legacyBytes = Buffer.byteLength(JSON.stringify(legacy));
    const compactBytes = Buffer.byteLength(JSON.stringify(compact));

    expect(legacyBytes).toBeGreaterThan(390_000);
    expect(compactBytes).toBeLessThan(105_000);
    expect(compact.exportValue).toBeUndefined();
    expect(compact.entries).toEqual([
      { key: 'a', priority: null },
      { key: 'b', priority: null },
    ]);

    const parsed = JSON.parse(JSON.stringify(compact)) as RtdbWireSnapshot;
    const clientHydrated = hydrateRtdbSnapshot(fakeClientRef('items/big'), parsed);
    expect(clientHydrated.val()).toEqual({ a: chunkA, b: chunkB });
    expect(clientHydrated.exportVal()).toEqual({ a: chunkA, b: chunkB });
    expect(clientHydrated.child('a').val()).toBe(chunkA);

    const adminHydrated = hydrateRemoteWireSnapshot(fakeAdminRef, '/items/big', parsed as never);
    expect(adminHydrated.val()).toEqual({ a: chunkA, b: chunkB });
    expect(adminHydrated.exportVal()).toEqual({ a: chunkA, b: chunkB });
    expect(adminHydrated.child('b').val()).toBe(chunkB);
  });

  it('reconstructs exportVal for sparse/nested arrays without sending exportValue', async () => {
    const sandbox = initializeSandbox();
    const db = getAdminDatabase(sandbox as never);
    await set(ref(db, 'items/arr'), { tags: { '0': 'one', '2': 'three' }, plain: { x: 1 } });
    const snap = await get(ref(db, 'items/arr'));

    const compact = rtdbSnapToWire(snap, RTDB_SNAPSHOT_ENCODING) as RtdbWireSnapshot;
    expect(compact.exportValue).toBeUndefined();

    const parsed = JSON.parse(JSON.stringify(compact)) as RtdbWireSnapshot;
    const clientHydrated = hydrateRtdbSnapshot(fakeClientRef('items/arr'), parsed);
    expect(Array.isArray((clientHydrated.val() as { tags: unknown }).tags)).toBe(true);
    expect(1 in ((clientHydrated.val() as { tags: unknown[] }).tags)).toBe(false);
    expect(clientHydrated.exportVal()).toEqual({ tags: { '0': 'one', '2': 'three' }, plain: { x: 1 } });
    expect(clientHydrated.child('tags').exportVal()).toEqual({ '0': 'one', '2': 'three' });
    expect(clientHydrated.child('plain').exportVal()).toEqual({ x: 1 });

    const adminHydrated = hydrateRemoteWireSnapshot(fakeAdminRef, '/items/arr', parsed as never);
    expect(adminHydrated.exportVal()).toEqual({ tags: { '0': 'one', '2': 'three' }, plain: { x: 1 } });
  });

  it('retains exportValue when priorities exist while still omitting duplicated entry payloads', async () => {
    const sandbox = initializeSandbox();
    const db = getAdminDatabase(sandbox as never);
    await setWithPriority(ref(db, 'items/ranked/first'), { score: 20 }, 10);
    await setWithPriority(ref(db, 'items/ranked/second'), { score: 10 }, 2);
    const snap = await get(query(ref(db, 'items/ranked'), orderByChild('score')));

    const compact = rtdbSnapToWire(snap, RTDB_SNAPSHOT_ENCODING) as RtdbWireSnapshot;
    expect(compact.exportValue).toEqual({
      second: { score: 10, '.priority': 2 },
      first: { score: 20, '.priority': 10 },
    });
    expect(compact.entries).toEqual([
      { key: 'second', priority: 2 },
      { key: 'first', priority: 10 },
    ]);

    const parsed = JSON.parse(JSON.stringify(compact)) as RtdbWireSnapshot;
    const clientHydrated = hydrateRtdbSnapshot(fakeClientRef('items/ranked'), parsed);
    const seen: Array<{ key: string | null; priority: unknown; exported: unknown }> = [];
    clientHydrated.forEach((child) => {
      seen.push({ key: child.key, priority: child.priority, exported: child.exportVal() });
    });
    expect(seen).toEqual([
      { key: 'second', priority: 2, exported: { score: 10, '.priority': 2 } },
      { key: 'first', priority: 10, exported: { score: 20, '.priority': 10 } },
    ]);
    expect(clientHydrated.child('first').exportVal()).toEqual({ score: 20, '.priority': 10 });

    const differ = new ChildWindowDiffer(
      { orderBy: { kind: 'child', path: 'score' }, bounds: [], limit: null },
      'child_added',
    );
    const deltas = differ.consume(parsed as never);
    expect(deltas).toEqual([
      { key: 'second', value: { score: 10 }, exportValue: { score: 10, '.priority': 2 }, previousChildName: null },
      { key: 'first', value: { score: 20 }, exportValue: { score: 20, '.priority': 10 }, previousChildName: 'second' },
    ]);

    const adminHydrated = hydrateRemoteWireSnapshot(fakeAdminRef, '/items/ranked', parsed as never);
    const adminKeys: Array<string | null> = [];
    adminHydrated.forEach((child) => {
      adminKeys.push(child.key);
    });
    expect(adminKeys).toEqual(['second', 'first']);
    expect(adminHydrated.child('first').exportVal()).toEqual({ score: 20, '.priority': 10 });
  });

  it('handles absent snapshots cleanly in compact mode', async () => {
    const sandbox = initializeSandbox();
    const db = getAdminDatabase(sandbox as never);
    const snap = await get(ref(db, 'items/missing'));
    const compact = rtdbSnapToWire(snap, RTDB_SNAPSHOT_ENCODING) as RtdbWireSnapshot;
    expect(compact.exists).toBe(false);
    expect(compact.exportValue).toBeUndefined();
    expect(compact.entries).toEqual([]);

    const clientHydrated = hydrateRtdbSnapshot(fakeClientRef('items/missing'), compact);
    expect(clientHydrated.exists()).toBe(false);
    expect(clientHydrated.val()).toBeNull();
    expect(clientHydrated.exportVal()).toBeNull();
  });
});
