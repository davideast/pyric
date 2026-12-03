/**
 * `pyric-admin` remote-dispatch arm — Storage (remote sandbox, slice 2).
 *
 * Same headless harness as remote-dispatch.test.ts (REAL worker host behind
 * the REAL bridge core + the EXACT production handle from
 * `createRemoteSandboxHandle`) with ONE deliberate upgrade: every frame on
 * BOTH relay legs (Node ⇄ bridge, bridge ⇄ tab) is round-tripped through
 * `JSON.parse(JSON.stringify(frame))` — modelling the two WS legs that the
 * slice-1 in-process pipe skipped. This is the binary-corruption regression
 * seam: a Blob/TypedArray smuggled into a frame would be mangled here
 * exactly as it would on the wire, so byte-equality assertions after the
 * round-trip prove the base64 encoding is what keeps bytes faithful.
 *
 * Coverage (per the slice-2 spike test plan):
 *   - save → download round-trip of non-UTF8 binary, byte-for-byte
 *   - contentType/metadata via save options (read back via the worker)
 *   - exists / delete / idempotent re-delete; `No such object` parity
 *   - cross-visibility with an independent direct worker port (one store)
 *   - 8 MiB cap: client-side rejection before send + host-side rejection
 *   - named buckets kept apart; createResumableUpload rejects without a byte route; streams as frames
 *   - getSignedUrl stub byte-identical to the local arm
 *   - deny-all page rules bypassed by the pinned admin lens
 *   - no-peer fail-fast through the storage API
 *   - the local in-process arm still selected for plain sandboxes
 *   - conformance: the same consumer assertions pass on BOTH arms
 */

import 'fake-indexeddb/auto';
import { afterEach, describe, it, expect } from 'bun:test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { initializeSandbox } from 'pyric/sandbox';
import { getFirestore } from 'pyric/firestore';
import { getStorageSandbox } from 'pyric/storage';

import { createBridge, type Bridge } from '../../../cli/src/bridge/server/bridge.js';
import { createConsumerSession } from '../../../cli/src/bridge/server/peer.js';
import { WORKER_RELAY_CAPABILITY, type BridgeMessage } from '../../../cli/src/bridge/protocol.js';
import { stableGetFilesApiResponse } from './stable-api-response.js';
import {
  createRemoteSandboxCore,
  createRemoteSandboxHandle,
  type RemoteSandbox,
} from '../../../cli/src/remote/index.js';
import {
  handleMessage,
  type HostCtx,
  type PortLike,
} from '../../../cli/src/serve/worker/host.js';
import type {
  InboundMessage,
  OutboundMessage,
} from '../../../cli/src/serve/worker/protocol.js';
import {
  bytesToBase64,
  MAX_STORAGE_OP_BYTES,
  MAX_STORAGE_OBJECT_BYTES,
} from '../../../cli/src/serve/worker/protocol.js';

import { initializeApp, deleteApp, getApps } from '../../src/app/index.js';
import { getStorage, type Storage } from '../../src/storage/index.js';

// ─── Harness (remote-dispatch.test.ts's, + JSON round-trips on both legs) ──

const SERVE_URL = 'http://localhost:5000';

const DENY_ALL_RULES = `
service firebase.storage {
  match /{allPaths=**} {
    allow read, write: if false;
  }
}`;

const OPEN_RULES = `
service firebase.storage {
  match /{allPaths=**} {
    allow read, write: if true;
  }
}`;

afterEach(async () => {
  await Promise.all(getApps().map((app) => deleteApp(app)));
});

/** Model a WS leg: the frame must survive JSON serialization VERBATIM. */
function overWire<T>(frame: T): T {
  return JSON.parse(JSON.stringify(frame)) as T;
}

let dbSeq = 0;
function makeWorkerCtx(opts: { rules?: string } = {}): HostCtx {
  const sandbox = initializeSandbox();
  // Isolate this ctx's storage store (fake-indexeddb's default DB name is
  // process-global) and configure the PAGE's rules when the test needs them
  // — first-call-per-sandbox, exactly how a served page configures rules.
  getStorageSandbox(sandbox, {
    dbName: `pyric-admin-remote-storage-${++dbSeq}-${Math.random().toString(36).slice(2, 8)}`,
    rules: opts.rules ?? OPEN_RULES,
  });
  return {
    db: getFirestore(sandbox),
    sandbox,
    instanceId: 'admin-remote-storage-test',
    subs: new Map(),
  };
}

/** Fake browser tab backed by the REAL worker host. Frames cross this leg
 *  through a JSON round-trip in BOTH directions (the bridge⇄tab WS). */
function connectTab(bridge: Bridge, ctx: HostCtx): void {
  let gen = 0;
  const port: PortLike = {
    postMessage(raw: unknown) {
      const m = raw as OutboundMessage;
      if (m.t === 'res') {
        bridge.handleSandboxMessage(
          overWire(
            m.ok
              ? { type: 'worker-res', id: m.id, ok: true, value: m.value }
              : { type: 'worker-res', id: m.id, ok: false, error: m.error },
          ) as BridgeMessage,
          gen,
        );
      } else if (m.t === 'snap') {
        bridge.handleSandboxMessage(
          overWire({ type: 'worker-snap', subId: m.subId, value: m.value }) as BridgeMessage,
          gen,
        );
      }
    },
  };
  const send = (msg: BridgeMessage): void => {
    if (gen === 0) gen = bridge.peerGeneration();
    const wire = overWire(msg);
    if (wire.type === 'worker-op') {
      void handleMessage(ctx, port, { ...wire.op, t: 'op', id: wire.id } as InboundMessage);
    } else if (wire.type === 'worker-sub') {
      void handleMessage(ctx, port, { ...wire.sub, t: 'sub', subId: wire.subId } as InboundMessage);
    } else if (wire.type === 'worker-unsub') {
      void handleMessage(ctx, port, { t: 'unsub', subId: wire.subId } as InboundMessage);
    }
  };
  bridge.registerSandboxPeer(send, [], 'fake-tab', [WORKER_RELAY_CAPABILITY]);
}

/** The EXACT production remote handle, with the Node⇄bridge leg JSON
 *  round-tripped in both directions. */
function connectRemote(bridge: Bridge): RemoteSandbox {
  let handleMsg: (msg: BridgeMessage) => void = () => {};
  const session = createConsumerSession(bridge, (msg) => handleMsg(overWire(msg)));
  const core = createRemoteSandboxCore(
    { send: (msg) => session.handleMessage(overWire(msg)) },
    { serveUrl: SERVE_URL },
  );
  handleMsg = core.handleMessage;
  core.start();
  return createRemoteSandboxHandle({
    channel: core.channel,
    serveUrl: SERVE_URL,
    close: () => core.dispose('remote sandbox connection closed by the client'),
  });
}

/** Independent direct worker port — the oracle proving admin operations
 *  really landed in the worker's store (and letting "the browser app"
 *  write from its side). */
let directOpSeq = 0;
function workerOp(ctx: HostCtx, op: Record<string, unknown>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const port: PortLike = {
      postMessage(raw: unknown) {
        const m = raw as OutboundMessage;
        if (m.t !== 'res') return;
        if (m.ok) resolve(m.value);
        else reject(Object.assign(new Error(m.error.message), { code: m.error.code }));
      },
    };
    void handleMessage(ctx, port, {
      ...op,
      t: 'op',
      id: `direct-${++directOpSeq}`,
    } as InboundMessage);
  });
}

function makeStack(opts: { rules?: string } = {}) {
  const bridge = createBridge({ mode: 'sandbox', version: 'test' });
  const ctx = makeWorkerCtx(opts);
  connectTab(bridge, ctx);
  const remote = connectRemote(bridge);
  const app = initializeApp({ sandbox: remote });
  return { bridge, ctx, remote, app };
}

/** Non-UTF8 binary (PNG magic + 0x00/0xFF runs) — the corruption payload. */
function binaryFixture(): Buffer {
  const bytes = Buffer.alloc(1024);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.fill(0x00, 8, 512);
  bytes.fill(0xff, 512, 1024);
  bytes[700] = 0x7f;
  return bytes;
}

// ─── Data plane ─────────────────────────────────────────────────────────────

describe('pyric-admin remote dispatch — Storage data plane', () => {
  it('save → download round-trips non-UTF8 binary byte-for-byte through JSON-round-tripped frames', async () => {
    const { app } = makeStack();
    const bucket = getStorage(app).bucket();
    const bytes = binaryFixture();

    await bucket.file('uploads/avatar.png').save(bytes, { contentType: 'image/png' });
    const [roundTripped] = await bucket.file('uploads/avatar.png').download();
    expect(Buffer.isBuffer(roundTripped)).toBe(true);
    expect(roundTripped.equals(bytes)).toBe(true);
  });

  it('save accepts string and Uint8Array inputs (local-arm input parity)', async () => {
    const { app } = makeStack();
    const bucket = getStorage(app).bucket();

    await bucket.file('reports/run-1.json').save('{"ok":true}', {
      contentType: 'application/json',
    });
    const [text] = await bucket.file('reports/run-1.json').download();
    expect(text.toString('utf8')).toBe('{"ok":true}');

    const raw = new Uint8Array([0, 255, 128, 1]);
    await bucket.file('raw/bytes').save(raw);
    const [back] = await bucket.file('raw/bytes').download();
    expect(Array.from(back)).toEqual([0, 255, 128, 1]);
  });

  it('contentType + metadata round-trip via save options (read back through the worker)', async () => {
    const { ctx, app } = makeStack();
    const bucket = getStorage(app).bucket();

    await bucket.file('docs/tagged.json').save(Buffer.from('{}'), {
      contentType: 'application/json',
      metadata: { cacheControl: 'no-store', metadata: { owner: 'ada' } },
    });

    const meta = (await workerOp(ctx, {
      method: 'storage.getMetadata',
      path: 'docs/tagged.json',
      actAs: { mode: 'admin' },
    })) as {
      contentType: string;
      cacheControl?: string;
      customMetadata?: Record<string, string>;
      size: number;
    };
    expect(meta.contentType).toBe('application/json');
    expect(meta.cacheControl).toBe('no-store');
    expect(meta.customMetadata).toEqual({ owner: 'ada' });
    expect(meta.size).toBe(2);
  });

  it('exists / delete / idempotent re-delete; missing download throws "No such object" (local parity)', async () => {
    const { app } = makeStack();
    const bucket = getStorage(app).bucket();
    const file = bucket.file('tmp/scratch');

    expect(await file.exists()).toEqual([false]);
    await file.save(Buffer.from('x'));
    expect(await file.exists()).toEqual([true]);

    await file.delete();
    expect(await file.exists()).toEqual([false]);
    await file.delete(); // idempotent — no throw

    await expect(file.download()).rejects.toThrow('No such object: pyric-default/tmp/scratch');
  });

  it('cross-visibility: a browser-side write (direct worker port) is readable via admin download, and vice versa', async () => {
    const { ctx, app } = makeStack();
    const bucket = getStorage(app).bucket();

    // "The browser app" uploads through its own port…
    await workerOp(ctx, {
      method: 'storage.putBytes',
      path: 'shared/from-browser.txt',
      dataB64: bytesToBase64(new TextEncoder().encode('hello from the page')),
      contentType: 'text/plain',
    });
    // …and the admin arm reads the SAME store.
    const [fromBrowser] = await bucket.file('shared/from-browser.txt').download();
    expect(fromBrowser.toString('utf8')).toBe('hello from the page');

    // Admin writes are visible to the browser side.
    await bucket.file('shared/from-admin.txt').save('hello from the server');
    const wire = (await workerOp(ctx, {
      method: 'storage.getBytes',
      path: 'shared/from-admin.txt',
    })) as { dataB64: string };
    expect(Buffer.from(wire.dataB64, 'base64').toString('utf8')).toBe('hello from the server');
  });

  it('getSignedUrl returns the deterministic local stub, byte-identical to the local arm', async () => {
    const { app } = makeStack();
    const remoteFile = getStorage(app).bucket().file('assets/logo.png');

    const localApp = initializeApp({ sandbox: initializeSandbox() }, `local-${Date.now()}`);
    const localFile = getStorage(localApp).bucket().file('assets/logo.png');

    const options = { action: 'read' as const, expires: 1_800_000_000_000 };
    const [remoteUrl] = await remoteFile.getSignedUrl(options);
    const [localUrl] = await localFile.getSignedUrl(options);
    expect(remoteUrl).toBe(localUrl);
    expect(remoteUrl).toBe(
      'pyric-sandbox-storage://pyric-default/assets/logo.png?expires=1800000000000&action=read',
    );
  });
});

// ─── Listing a wide, deep tree (#1183) ─────────────────────────────────────

/**
 * 1,443 objects, a folder per object, as the store in #1183 holds them: 1,000
 * single-object folders under `media/`, 400 under `users/`, a chain 40
 * folders deep with an object at each level, and two root files that sort on
 * either side of `media/`.
 */
function wideTreeNames(): string[] {
  const media = Array.from({ length: 1000 }, (_, n) => `media/${n}/original.jpg`);
  const users = Array.from({ length: 400 }, (_, n) => `users/u${n}/avatar.png`);
  const deep = Array.from({ length: 41 }, (_, depth) => `${['deep', ...Array.from({ length: depth }, () => 'd')].join('/')}/level.txt`);
  return [...media, ...users, ...deep, 'media-index.json', 'media0.txt'];
}

async function seed(bucket: ReturnType<Storage['bucket']>, names: readonly string[]): Promise<void> {
  for (let start = 0; start < names.length; start += 64) {
    await Promise.all(names.slice(start, start + 64).map((name) => bucket.file(name).save(name)));
  }
}

const fileNames = (files: Array<{ name: string }>): string[] => files.map((file) => file.name);

describe('pyric-admin remote dispatch: getFiles over a wide, deep tree (#1183)', () => {
  const NAMES = wideTreeNames();

  it('lists every query the local arm lists, in the same order, and leaves the client usable', async () => {
    const { app, ctx } = makeStack();
    // This in-memory host has nothing to persist; skip the flush so 1,443 saves log nothing.
    ctx.flushPersistence = async () => {};
    const remote = getStorage(app).bucket();
    const local = getStorage(initializeApp({ sandbox: initializeSandbox() }, `local-wide-${Date.now()}`)).bucket();
    await seed(remote, NAMES);
    await seed(local, NAMES);

    const queries = [
      {},
      { prefix: 'media/' },
      { prefix: 'media' },
      { maxResults: 100 },
      { prefix: 'media/', maxResults: 100 },
      { prefix: 'media/', delimiter: '/' },
      { delimiter: '/' },
      { prefix: 'deep/d/d/' },
      { autoPaginate: false },
    ];
    for (const query of queries) {
      const [remoteFiles, remoteNext, remoteResponse] = await remote.getFiles(query);
      const [localFiles, localNext, localResponse] = await local.getFiles(query);
      expect({ query, names: fileNames(remoteFiles) }).toEqual({ query, names: fileNames(localFiles) });
      expect(remoteNext).toEqual(localNext);
      expect(stableGetFilesApiResponse(remoteResponse)).toEqual(stableGetFilesApiResponse(localResponse));
    }
    expect(fileNames((await remote.getFiles())[0])).toEqual([...NAMES].sort());

    // Page by page with pageToken, as a caller that reads one page at a time does.
    let remoteQuery: Record<string, unknown> | null = { prefix: 'media/', maxResults: 300 };
    let localQuery: Record<string, unknown> | null = { prefix: 'media/', maxResults: 300 };
    while (remoteQuery !== null && localQuery !== null) {
      const [remoteFiles, nextRemote]: [Array<{ name: string }>, Record<string, unknown> | null, unknown] = await remote.getFiles(remoteQuery);
      const [localFiles, nextLocal]: [Array<{ name: string }>, Record<string, unknown> | null, unknown] = await local.getFiles(localQuery);
      expect(fileNames(remoteFiles)).toEqual(fileNames(localFiles));
      remoteQuery = nextRemote;
      localQuery = nextLocal;
    }
    expect(remoteQuery).toEqual(localQuery);

    const [metadata] = await remote.file('media/7/original.jpg').getMetadata();
    expect(metadata.name).toBe('media/7/original.jpg');
  }, 120_000);
});

// ─── Remediating throws + caps ──────────────────────────────────────────────

describe('pyric-admin remote dispatch — Storage remediating throws', () => {
  it('keeps each named bucket apart on the host, and names the default bucket by storageBucket', async () => {
    const { ctx, remote } = makeStack();
    const app = initializeApp({ sandbox: remote, storageBucket: 'demo-app.appspot.com' }, 'configured');
    const storage = getStorage(app);
    expect(storage.bucket().name).toBe('demo-app.appspot.com');
    expect(getStorage(initializeApp({ sandbox: remote }, 'unconfigured')).bucket().name).toBe('pyric-default');

    await storage.bucket().file('shared/a.txt').save('default');
    await storage.bucket('demo-app-upload-staging').file('shared/a.txt').save('staging');
    expect((await storage.bucket().file('shared/a.txt').download())[0].toString()).toBe('default');
    expect((await storage.bucket('demo-app-upload-staging').file('shared/a.txt').download())[0].toString()).toBe('staging');
    expect((await storage.bucket().file('shared/a.txt').getMetadata())[0].bucket).toBe('demo-app.appspot.com');

    // The configured default bucket is the host's default bucket, which the page reads.
    const page = (await workerOp(ctx, { method: 'storage.getMetadata', path: 'shared/a.txt' })) as { size: number };
    expect(page.size).toBe('default'.length);
    // Its configured name and 'pyric-default' reach the same objects.
    expect((await storage.bucket('pyric-default').file('shared/a.txt').download())[0].toString()).toBe('default');
    const named = (await workerOp(ctx, { method: 'storage.getMetadata', bucket: 'demo-app.appspot.com', path: 'shared/a.txt' })) as { size: number };
    expect(named.size).toBe('default'.length);
    await expect(workerOp(ctx, { method: 'storage.getMetadata', bucket: 'demo-app-upload-staging', path: 'missing' })).rejects.toThrow(/object-not-found/);
  });

  it('createResumableUpload rejects on a host without an HTTP byte route', async () => {
    const { app } = makeStack();
    await expect(getStorage(app).bucket().file('x/y').createResumableUpload({ metadata: { contentType: 'image/png' } }))
      .rejects.toThrow(/not implemented .* without an HTTP byte route/);
  });

  it('rejects an over-cap save CLIENT-SIDE if exceeding MAX_STORAGE_OBJECT_BYTES (512 MiB)', async () => {
    const { app } = makeStack();
    const file = getStorage(app).bucket().file('big/blob');
    const fakeOversized = {
      buffer: new ArrayBuffer(0),
      byteOffset: 0,
      byteLength: MAX_STORAGE_OBJECT_BYTES + 1,
    } as unknown as Buffer;
    try {
      await file.save(fakeOversized);
      throw new Error('expected rejection');
    } catch (err) {
      expect((err as { code?: string }).code).toBe('storage/quota-exceeded');
      expect((err as Error).message).toContain('512 MiB');
    }
    expect(await file.exists()).toEqual([false]);
  });

  it('rejects an over-cap un-ranged download HOST-SIDE, while file.download() chunks safely', async () => {
    const { ctx, app } = makeStack();
    // Plant an over-cap object directly in the worker's store (the page's
    // own in-worker surface has no cap).
    const { uploadBytes, ref } = await import('pyric/storage');
    const storage = getStorageSandbox(ctx.sandbox);
    await uploadBytes(ref(storage, 'big/native'), new Uint8Array(MAX_STORAGE_OP_BYTES + 1));

    // Direct un-ranged storage.getBytes over the wire still rejects on the host
    await expect(
      workerOp(ctx, { method: 'storage.getBytes', path: 'big/native' }),
    ).rejects.toThrow(/8 MiB/);

    // But file.download() downloads in 4 MiB ranges safely (ADR 0015)
    const file = getStorage(app).bucket().file('big/native');
    const [back] = await file.download();
    expect(back.byteLength).toBe(MAX_STORAGE_OP_BYTES + 1);
  });

  it('streams move bytes as frames on a SharedWorker host', async () => {
    const { app } = makeStack();
    const file = getStorage(app).bucket().file('x/y');
    const bytes = Buffer.from(Array.from({ length: 5 * 1024 * 1024 + 9 }, (_, index) => index % 251));
    await pipeline(Readable.from([bytes.subarray(0, 1000), bytes.subarray(1000)]), file.createWriteStream({ contentType: 'audio/wav' }));
    const chunks: Buffer[] = [];
    for await (const chunk of file.createReadStream({ start: 4 * 1024 * 1024 - 5, end: 4 * 1024 * 1024 + 4 })) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).equals(bytes.subarray(4 * 1024 * 1024 - 5, 4 * 1024 * 1024 + 5))).toBe(true);
    const [whole] = await file.download();
    expect(whole.equals(bytes)).toBe(true);
  });
});

// ─── Rules: the pinned admin lens bypasses page-configured rules ────────────

describe('pyric-admin remote dispatch — Storage vs page-configured rules', () => {
  it('deny-all page rules: every admin File op still succeeds (rules bypass), while page ops stay denied', async () => {
    const { ctx, app } = makeStack({ rules: DENY_ALL_RULES });
    const bucket = getStorage(app).bucket();
    const file = bucket.file('locked/secret.bin');
    const bytes = binaryFixture();

    // The PAGE (no lens) is denied — the rules are genuinely live.
    await expect(
      workerOp(ctx, {
        method: 'storage.putBytes',
        path: 'locked/secret.bin',
        dataB64: bytesToBase64(bytes),
      }),
    ).rejects.toThrow(/unauthorized/);

    // The admin arm bypasses: full CRUD against the same denied tree.
    await file.save(bytes, { contentType: 'application/octet-stream' });
    expect(await file.exists()).toEqual([true]);
    const [back] = await file.download();
    expect(back.equals(bytes)).toBe(true);

    // Page reads stay denied even though the object now exists.
    await expect(
      workerOp(ctx, { method: 'storage.getBytes', path: 'locked/secret.bin' }),
    ).rejects.toThrow(/unauthorized/);

    await file.delete();
    expect(await file.exists()).toEqual([false]);
  });
});

// ─── Arm selection + no-peer failure mode ───────────────────────────────────

describe('pyric-admin remote dispatch — Storage arm selection', () => {
  it('routes a remote-branded sandbox to the remote arm (no local state, no onEvent hook)', async () => {
    const { ctx, app } = makeStack();
    // The handle's `onEvent` throws — the local arm subscribes to it when
    // creating its WeakMap state, so a working handle + a write landing in
    // the WORKER's store proves the remote arm was selected.
    const bucket = getStorage(app).bucket();
    await bucket.file('dispatch/probe').save('via remote arm');
    const wire = (await workerOp(ctx, {
      method: 'storage.getBytes',
      path: 'dispatch/probe',
    })) as { dataB64: string };
    expect(Buffer.from(wire.dataB64, 'base64').toString('utf8')).toBe('via remote arm');
  });

  it('getStorage(app) reuses one remote Storage per handle', () => {
    const { app } = makeStack();
    expect(getStorage(app)).toBe(getStorage(app));
  });

  it('isolates distinct storageBucket names across multiple remote admin apps on the same host', async () => {
    const { remote, ctx } = makeStack();
    const appAlpha = initializeApp({ sandbox: remote, storageBucket: 'bucket-alpha' }, 'remote-bucket-alpha');
    const appBeta = initializeApp({ sandbox: remote, storageBucket: 'bucket-beta' }, 'remote-bucket-beta');

    await getStorage(appAlpha).bucket().file('docs/doc-1.txt').save('alpha-payload');
    await getStorage(appBeta).bucket().file('docs/doc-1.txt').save('beta-payload');

    const [alphaBytes] = await getStorage(appAlpha).bucket().file('docs/doc-1.txt').download();
    const [betaBytes] = await getStorage(appBeta).bucket().file('docs/doc-1.txt').download();
    const [betaViaAlpha] = await getStorage(appAlpha).bucket('bucket-beta').file('docs/doc-1.txt').download();
    expect(alphaBytes.toString('utf8')).toBe('alpha-payload');
    expect(betaBytes.toString('utf8')).toBe('beta-payload');
    expect(betaViaAlpha.toString('utf8')).toBe('beta-payload');

    const listedBeta = (await workerOp(ctx, {
      method: 'storage.listAll',
      path: 'docs',
      bucket: 'bucket-beta',
    })) as { items: Array<{ fullPath: string }> };
    expect(listedBeta.items.map((item) => item.fullPath)).toEqual(['docs/doc-1.txt']);
  });

  it('rejects retained remote Storage handles after deleteApp(app) without invalidating sibling apps', async () => {
    const { app, remote } = makeStack();
    const sibling = initializeApp({ sandbox: remote }, 'sibling-active');
    const storage = getStorage(app);
    const bucket = storage.bucket();
    const file = bucket.file('docs/item-1.txt');
    const siblingBucket = getStorage(sibling).bucket();

    await deleteApp(app);

    await expect(Promise.resolve().then(() => storage.bucket())).rejects.toMatchObject({
      code: 'app/app-deleted',
    });
    await expect(Promise.resolve().then(() => file.save('after-delete'))).rejects.toMatchObject({
      code: 'app/app-deleted',
    });

    await siblingBucket.file('docs/item-2.txt').save('still-active');
    const [bytes] = await siblingBucket.file('docs/item-2.txt').download();
    expect(bytes.toString('utf8')).toBe('still-active');
  });

  it('normalizes inverted, negative, and out-of-range download({ start, end }) bounds on byte-routed handles', async () => {
    const { app, bridge } = makeStack();
    const payload = Buffer.from('0123456789', 'utf8');

    const httpServer = createServer((req, res) => {
      const rangeHeader = req.headers.range;
      const match = rangeHeader === undefined ? null : /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (match && match[1] !== '') {
        const start = Number(match[1]);
        if (start >= payload.length) {
          res.writeHead(416, { 'content-range': `bytes */${payload.length}` }).end();
          return;
        }
        const end = match[2] === '' ? payload.length - 1 : Math.min(Number(match[2]), payload.length - 1);
        if (end >= start) {
          const slice = payload.subarray(start, end + 1);
          res
            .writeHead(206, {
              'content-range': `bytes ${start}-${end}/${payload.length}`,
              'content-length': String(slice.length),
            })
            .end(slice);
          return;
        }
      }
      res.writeHead(200, { 'content-length': String(payload.length) }).end(payload);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

    try {
      let handleMsg: (msg: BridgeMessage) => void = () => {};
      const session = createConsumerSession(bridge, (msg) => handleMsg(overWire(msg)));
      const core = createRemoteSandboxCore(
        { send: (msg) => session.handleMessage(overWire(msg)) },
        { serveUrl: baseUrl },
      );
      handleMsg = core.handleMessage;
      core.start();
      const routedHandle = createRemoteSandboxHandle({
        channel: {
          ...core.channel,
          byteRoute: async () => ({
            baseUrl,
            sessionToken: async () => 'test-session-token',
          }),
        },
        serveUrl: baseUrl,
        close: () => core.dispose('closed'),
      });

      await getStorage(app).bucket().file('items/item-1.txt').save(payload);

      const localApp = initializeApp({ sandbox: initializeSandbox() }, 'range-local');
      const localBucket = getStorage(localApp).bucket();
      await localBucket.file('items/item-1.txt').save(payload);

      const remoteApp = initializeApp({ sandbox: routedHandle }, 'range-routed');
      const remoteBucket = getStorage(remoteApp).bucket();

      for (const options of [
        { start: 2, end: 5 },
        { start: 5, end: 2 },
        { start: -3 },
        { start: -3, end: -2 },
        { start: 100 },
      ]) {
        const [localSlice] = await localBucket.file('items/item-1.txt').download(options);
        const [remoteSlice] = await remoteBucket.file('items/item-1.txt').download(options);
        expect(remoteSlice.toString('utf8')).toBe(localSlice.toString('utf8'));
      }
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it('still routes a plain in-process sandbox to the local arm', async () => {
    const app = initializeApp({ sandbox: initializeSandbox() });
    const bucket = getStorage(app).bucket();
    await bucket.file('local/probe').save('via local arm');
    const [back] = await bucket.file('local/probe').download();
    expect(back.toString('utf8')).toBe('via local arm');
    // Local-arm signature: real multi-bucket isolation still works.
    const other = getStorage(app).bucket('secondary');
    expect(await other.file('local/probe').exists()).toEqual([false]);
  });
});

describe('pyric-admin remote dispatch — Storage with no browser tab', () => {
  it('fails fast with the "open <serve url>" guidance through the storage API', async () => {
    const bridge = createBridge({ mode: 'sandbox', version: 'test' });
    const remote = connectRemote(bridge); // NO tab registered
    const app = initializeApp({ sandbox: remote });
    const file = getStorage(app).bucket().file('x/y');

    const started = Date.now();
    await expect(file.save(Buffer.from('x'))).rejects.toThrow(/open http:\/\/localhost:5000/);
    await expect(file.download()).rejects.toThrow(/open http:\/\/localhost:5000/);
    await expect(file.exists()).rejects.toThrow(/open http:\/\/localhost:5000/);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

// ─── Conformance: one consumer flow, two arms ───────────────────────────────

describe('pyric-admin storage conformance — same assertions, both arms', () => {
  function runConsumerFlow(storage: Storage): Promise<void> {
    return (async () => {
      const bucket = storage.bucket();
      const file = bucket.file('conformance/data.json');

      expect(await file.exists()).toEqual([false]);
      await expect(file.download()).rejects.toThrow(/No such object/);

      await file.save(Buffer.from('{"n":1}'), { contentType: 'application/json' });
      expect(await file.exists()).toEqual([true]);
      const [buf] = await file.download();
      expect(buf.toString('utf8')).toBe('{"n":1}');

      // Overwrite replaces content (no append semantics).
      await file.save('{"n":2}');
      const [buf2] = await file.download();
      expect(buf2.toString('utf8')).toBe('{"n":2}');

      const [url] = await file.getSignedUrl({ action: 'read', expires: 1_800_000_000_000 });
      expect(url).toBe(
        'pyric-sandbox-storage://pyric-default/conformance/data.json?expires=1800000000000&action=read',
      );

      // `resumable` chooses a transport only; the object is the same.
      await file.save(Buffer.from('{"n":3}'), { resumable: true });
      expect((await file.download())[0].toString('utf8')).toBe('{"n":3}');

      // A named bucket holds its own objects; copy reaches across buckets.
      const staging = storage.bucket('conformance-staging');
      const staged = staging.file('conformance/data.json');
      expect(await staged.exists()).toEqual([false]);
      await staged.save('staged', { metadata: { contentType: 'text/plain', metadata: { owner: 'u1' } } });
      expect((await file.download())[0].toString('utf8')).toBe('{"n":3}');
      expect((await staged.getMetadata())[0].bucket).toBe('conformance-staging');
      const [copy, copied] = await staged.copy(bucket.file('conformance/copied.txt'), {
        metadata: { firebaseStorageDownloadTokens: 'tok-copy' },
      });
      expect(copy.bucket.name).toBe(bucket.name);
      expect(copied).toMatchObject({ name: 'conformance/copied.txt', contentType: 'text/plain', size: '6' });
      expect(copied.metadata).toEqual({ owner: 'u1', firebaseStorageDownloadTokens: 'tok-copy' });
      expect((await copy.download())[0].toString('utf8')).toBe('staged');
      expect(await bucket.file('conformance/copied.txt').exists()).toEqual([true]);
      expect(await staging.file('conformance/copied.txt').exists()).toEqual([false]);
      await staged.delete();
      await copy.delete();

      await file.delete();
      await file.delete(); // idempotent
      expect(await file.exists()).toEqual([false]);
    })();
  }

  it('local arm passes the consumer flow', async () => {
    const app = initializeApp({ sandbox: initializeSandbox() });
    await runConsumerFlow(getStorage(app));
  });

  it('remote arm passes the identical consumer flow', async () => {
    const { app } = makeStack();
    await runConsumerFlow(getStorage(app));
  });
});
