import { describe, expect, test } from 'bun:test';
import { getFirestore } from 'pyric/firestore';
import { createMemoryBackend } from 'pyric/sandbox';
import { createSandboxRoot } from 'pyric/sandbox/internal';
import type { HostCtx } from '../../../../src/serve/worker/host-context.js';
import type { InboundMessage, OutboundMessage } from '../../../../src/serve/worker/protocol.js';
import {
  attachWorkerHost,
  isDedicatedWorkerScope,
  type HostMessagePort,
} from '../../../../src/serve/worker/worker-scope.js';
import {
  LEADER_NAMESPACE,
  LEADER_PROTOCOL_VERSION,
  createLeaderClientPort,
  createMainThreadWorkerScope,
  isLeaderEnvelope,
  mintLeaderEpoch,
  type LeaderEnvelope,
} from '../../../../src/serve/worker/leader/index.js';
import { createSequenceGate } from '../../../../src/serve/worker/leader/protocol.js';
import { doc } from '../../../../src/serve/worker/client/firestore-refs.js';
import { getDoc } from '../../../../src/serve/worker/client/firestore-reads.js';
import { setDoc } from '../../../../src/serve/worker/client/firestore-writes.js';
import type { ClientDb } from '../../../../src/serve/worker/client/handles.js';
import { createFakeBroadcastBus, flushMicrotasks } from './fake-browser-env.js';

const HDR = { v: LEADER_PROTOCOL_VERSION, ns: LEADER_NAMESPACE } as const;

function makeOp(id: string): InboundMessage {
  return { t: 'op', id, method: 'getVersion' };
}

describe('leader protocol and sequence gate', () => {
  test('mintLeaderEpoch emits 16 lowercase hex chars and isLeaderEnvelope rejects invalid frames', () => {
    const epoch = mintLeaderEpoch();
    expect(epoch).toMatch(/^[a-f0-9]{16}$/);
    expect(isLeaderEnvelope(null)).toBe(false);
    expect(isLeaderEnvelope([])).toBe(false);
    expect(isLeaderEnvelope({ v: 2, ns: LEADER_NAMESPACE, kind: 'discover', clientId: 'c1' })).toBe(false);
    expect(isLeaderEnvelope({ ...HDR, kind: 'discover', clientId: '' })).toBe(false);
    expect(isLeaderEnvelope({ ...HDR, kind: 'leader-ready', leaderId: 'l1', epoch, term: 0 })).toBe(false);
    expect(isLeaderEnvelope({ ...HDR, kind: 'to-host', leaderId: 'l1', clientId: 'c1', sessionId: 's1', seq: 1 })).toBe(false);
    expect(isLeaderEnvelope({ ...HDR, kind: 'leader-ready', leaderId: 'l1', epoch, term: 1 })).toBe(true);
  });

  test('createSequenceGate delivers in order, deduplicates, and triggers overflow', () => {
    const delivered: string[] = [];
    let overflows = 0;
    const gate = createSequenceGate<string>(
      (item) => delivered.push(item),
      { maxBuffered: 2, onOverflow: () => { overflows += 1; } },
    );

    gate.push(0, 'bad');
    gate.push(3, 'three');
    gate.push(3, 'three-dup');
    gate.push(2, 'two');
    expect(delivered).toEqual([]);
    gate.push(1, 'one');
    gate.push(1, 'one-dup');
    expect(delivered).toEqual(['one', 'two', 'three']);
    expect(overflows).toBe(0);

    // Gap at 4: buffer 5 and 6, then 7 overflows and clears the buffer.
    gate.push(5, 'five');
    gate.push(6, 'six');
    gate.push(7, 'seven');
    expect(overflows).toBe(1);
    gate.push(4, 'four');
    expect(delivered).toEqual(['one', 'two', 'three', 'four']);
  });
});

describe('createMainThreadWorkerScope', () => {
  test('classifies as shared scope and handles discover, attach-ack, ordering, and detach', async () => {
    const bus = createFakeBroadcastBus();
    const hostChannel = bus.open('pyric:leader:test');
    const peerChannel = bus.open('pyric:leader:test');
    const seen: LeaderEnvelope[] = [];
    peerChannel.addEventListener('message', (ev) => {
      if (isLeaderEnvelope(ev.data)) seen.push(ev.data);
    });

    const epoch = mintLeaderEpoch();
    const scope = createMainThreadWorkerScope({
      leaderId: 'leader-1',
      epoch,
      term: 3,
      channel: hostChannel,
    });
    expect(isDedicatedWorkerScope(scope)).toBe(false);
    expect('postMessage' in scope).toBe(false);
    expect(() => scope.announceReady()).toThrow(/onconnect/);

    const connected: Array<{ port: HostMessagePort; received: string[]; closed: boolean }> = [];
    scope.onconnect = (event) => {
      const port = event.ports[0] as unknown as HostMessagePort;
      const record = { port, received: [] as string[], closed: false };
      port.addEventListener?.('close', () => { record.closed = true; });
      port.onmessage = (msgEvent) => {
        const msg = msgEvent.data;
        if (msg.t === 'op') {
          record.received.push(msg.id);
          port.postMessage({ t: 'res', id: msg.id, ok: true, value: msg.id });
        }
      };
      // Synchronous outbound frame inside onconnect must arrive after attach-ack.
      port.postMessage({ t: 'res', id: 'hello', ok: true, value: 'sync' });
      connected.push(record);
    };

    scope.announceReady();
    await flushMicrotasks();
    expect(seen.map((m) => m.kind)).toEqual(['leader-ready']);

    peerChannel.postMessage({ ...HDR, kind: 'discover', clientId: 'c1' });
    await flushMicrotasks();
    expect(seen.map((m) => m.kind)).toEqual(['leader-ready', 'leader-ready']);

    // Attach c1 and c2; verify attach-ack precedes synchronous to-client frame.
    seen.length = 0;
    peerChannel.postMessage({ ...HDR, kind: 'attach', leaderId: 'leader-1', clientId: 'c1', sessionId: 's1' });
    peerChannel.postMessage({ ...HDR, kind: 'attach', leaderId: 'leader-1', clientId: 'c2', sessionId: 's1' });
    await flushMicrotasks();
    expect(scope.activePortCount()).toBe(2);
    const c1Kinds = seen
      .filter((m) => 'clientId' in m && m.clientId === 'c1')
      .map((m) => m.kind);
    expect(c1Kinds).toEqual(['attach-ack', 'to-client']);

    // Duplicate attach with the same sessionId re-acks without creating a new port.
    peerChannel.postMessage({ ...HDR, kind: 'attach', leaderId: 'leader-1', clientId: 'c1', sessionId: 's1' });
    await flushMicrotasks();
    expect(connected.length).toBe(2);

    // Out-of-order and duplicate frames on c1 are delivered strictly in seq order.
    peerChannel.postMessage({ ...HDR, kind: 'to-host', leaderId: 'leader-1', clientId: 'c1', sessionId: 's1', seq: 2, message: makeOp('op-2') });
    peerChannel.postMessage({ ...HDR, kind: 'to-host', leaderId: 'leader-1', clientId: 'c1', sessionId: 's1', seq: 1, message: makeOp('op-1') });
    peerChannel.postMessage({ ...HDR, kind: 'to-host', leaderId: 'leader-1', clientId: 'c1', sessionId: 's1', seq: 1, message: makeOp('op-1-dup') });
    // Frames for another leader are ignored.
    peerChannel.postMessage({ ...HDR, kind: 'to-host', leaderId: 'leader-other', clientId: 'c1', sessionId: 's1', seq: 3, message: makeOp('op-other') });
    await flushMicrotasks();
    expect(connected[0]!.received).toEqual(['op-1', 'op-2']);
    expect(connected[1]!.received).toEqual([]);

    // Superseding c1 with session s2 closes s1 and drops stale s1 frames.
    peerChannel.postMessage({ ...HDR, kind: 'attach', leaderId: 'leader-1', clientId: 'c1', sessionId: 's2' });
    peerChannel.postMessage({ ...HDR, kind: 'to-host', leaderId: 'leader-1', clientId: 'c1', sessionId: 's1', seq: 3, message: makeOp('stale') });
    peerChannel.postMessage({ ...HDR, kind: 'detach', leaderId: 'leader-1', clientId: 'c1', sessionId: 's1' });
    peerChannel.postMessage({ ...HDR, kind: 'to-host', leaderId: 'leader-1', clientId: 'c1', sessionId: 's2', seq: 1, message: makeOp('fresh') });
    await flushMicrotasks();
    expect(connected[0]!.closed).toBe(true);
    expect(connected[0]!.received).toEqual(['op-1', 'op-2']);
    expect(connected[2]!.closed).toBe(false);
    expect(connected[2]!.received).toEqual(['fresh']);
    expect(scope.activePortCount()).toBe(2);

    // Detach c2 closes its port.
    peerChannel.postMessage({ ...HDR, kind: 'detach', leaderId: 'leader-1', clientId: 'c2', sessionId: 's1' });
    await flushMicrotasks();
    expect(connected[1]!.closed).toBe(true);
    expect(scope.activePortCount()).toBe(1);

    // announceLeaving fires once, rejects new attaches/discover, and close tears down remaining ports.
    seen.length = 0;
    scope.announceLeaving();
    scope.announceLeaving();
    peerChannel.postMessage({ ...HDR, kind: 'discover', clientId: 'c3' });
    peerChannel.postMessage({ ...HDR, kind: 'attach', leaderId: 'leader-1', clientId: 'c3', sessionId: 's1' });
    await flushMicrotasks();
    expect(seen.map((m) => m.kind)).toEqual(['leader-leaving']);
    expect(scope.activePortCount()).toBe(1);

    scope.close();
    scope.close();
    await flushMicrotasks();
    expect(scope.isClosed()).toBe(true);
    expect(scope.activePortCount()).toBe(0);
    expect(connected[2]!.closed).toBe(true);
    expect(seen.map((m) => m.kind)).toEqual(['leader-leaving']);

    hostChannel.close();
    peerChannel.close();
  });

  test('closes a remote client port on inbound sequence overflow', async () => {
    const bus = createFakeBroadcastBus();
    const hostChannel = bus.open('pyric:leader:overflow');
    const peerChannel = bus.open('pyric:leader:overflow');
    const errors: unknown[] = [];
    const scope = createMainThreadWorkerScope({
      leaderId: 'leader-1',
      epoch: mintLeaderEpoch(),
      term: 1,
      channel: hostChannel,
      maxBufferedFrames: 1,
      onError: (err) => errors.push(err),
    });
    let closed = false;
    scope.onconnect = (event) => {
      const port = event.ports[0] as unknown as HostMessagePort;
      port.addEventListener?.('close', () => { closed = true; });
      port.onmessage = () => {};
    };
    scope.announceReady();

    peerChannel.postMessage({ ...HDR, kind: 'attach', leaderId: 'leader-1', clientId: 'c1', sessionId: 's1' });
    peerChannel.postMessage({ ...HDR, kind: 'to-host', leaderId: 'leader-1', clientId: 'c1', sessionId: 's1', seq: 2, message: makeOp('a') });
    peerChannel.postMessage({ ...HDR, kind: 'to-host', leaderId: 'leader-1', clientId: 'c1', sessionId: 's1', seq: 3, message: makeOp('b') });
    await flushMicrotasks();

    expect(closed).toBe(true);
    expect(scope.activePortCount()).toBe(0);
    expect(errors.length).toBe(1);
    scope.close();
    hostChannel.close();
    peerChannel.close();
  });

  test('connectLocal isolates payloads with structuredClone and drains FIFO across scope.close()', async () => {
    let closeCallbacks = 0;
    const scope = createMainThreadWorkerScope({
      leaderId: 'leader-local',
      epoch: mintLeaderEpoch(),
      term: 1,
      onClose: () => { closeCallbacks += 1; },
    });

    let hostPort: HostMessagePort | null = null;
    const hostReceived: InboundMessage[] = [];
    scope.onconnect = (event) => {
      hostPort = event.ports[0] as unknown as HostMessagePort;
      hostPort.onmessage = (ev) => hostReceived.push(ev.data);
    };

    const link = scope.connectLocal('local-1');
    const clientReceived: OutboundMessage[] = [];
    link.setOnMessage((msg) => clientReceived.push(msg));

    const payload: Record<string, unknown> = { count: 1 };
    link.send({ t: 'appConfig', options: payload });
    payload.count = 99;
    await flushMicrotasks();
    expect(hostReceived[0]).toEqual({ t: 'appConfig', options: { count: 1 } });

    const replyValue = { ok: true };
    const nextEpoch = mintLeaderEpoch();
    hostPort!.postMessage({ t: 'res', id: 'r1', ok: true, value: replyValue });
    replyValue.ok = false;
    hostPort!.postMessage({ t: 'runtime-reload', epoch: nextEpoch });
    scope.close();
    // Posted after close must be ignored.
    hostPort!.postMessage({ t: 'res', id: 'r2', ok: true, value: 'late' });
    await flushMicrotasks();

    expect(clientReceived).toEqual([
      { t: 'res', id: 'r1', ok: true, value: { ok: true } },
      { t: 'runtime-reload', epoch: nextEpoch },
    ]);
    expect(closeCallbacks).toBe(1);
    expect(() => scope.connectLocal('local-2')).toThrow(/closing/);
    link.close();
  });

  test('attaches cleanly to the full attachWorkerHost in shared mode', async () => {
    const bus = createFakeBroadcastBus();
    const hostChannel = bus.open('pyric:leader:full');
    const clientChannel = bus.open('pyric:leader:full');
    const sandbox = createSandboxRoot();
    await sandbox.enablePersistence({ key: 'full-scope-test', injectedBackend: createMemoryBackend() });
    const ctx: HostCtx = {
      db: getFirestore(sandbox),
      sandbox,
      instanceId: 'inst-1',
      subs: new Map(),
    };
    const epoch = mintLeaderEpoch();
    const scope = createMainThreadWorkerScope({
      leaderId: 'leader-full',
      epoch,
      term: 1,
      channel: hostChannel,
    });
    const attached = attachWorkerHost({
      scope,
      getCtx: async () => ctx,
      currentCtx: () => ctx,
      workerEpoch: epoch,
    });
    expect(attached.mode).toBe('shared');
    scope.announceReady();

    const client = createLeaderClientPort({ clientId: 'peer-1', channel: clientChannel });
    try {
      await client.ready;
      const db: ClientDb = { __kind: 'client-db', type: 'firestore', port: client.port };
      await setDoc(doc(db, 'items/one'), { label: 'hello' });
      const snap = await getDoc(doc(db, 'items/one'));
      expect(snap.data()).toEqual({ label: 'hello' });
    } finally {
      client.close();
      scope.close();
      hostChannel.close();
      clientChannel.close();
      sandbox.dispose();
    }
  });
});
