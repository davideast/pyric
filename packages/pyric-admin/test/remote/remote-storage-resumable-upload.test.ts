// Remote `pyric-admin/storage` File.createResumableUpload() option forwarding:
// non-negative safe integer `metadata.contentLength` maps to `expectedSize` on
// `storage.createUploadSession` without leaking `contentLength` into stored metadata.

import { afterEach, describe, expect, it } from 'bun:test';
import { REMOTE_SANDBOX, type RemoteSandbox, type RemoteSandboxChannel } from 'pyric/sandbox';
import { deleteApp, getApps, initializeApp } from '../../src/app/index.js';
import { getStorage } from '../../src/storage/index.js';

afterEach(async () => {
  await Promise.all(getApps().map((app) => deleteApp(app)));
});

interface RecordedOp {
  method: string;
  [key: string]: unknown;
}

function makeRemoteApp(baseUrl = 'http://127.0.0.1:4123'): {
  app: ReturnType<typeof initializeApp>;
  ops: RecordedOp[];
} {
  const ops: RecordedOp[] = [];
  const channel: RemoteSandboxChannel = {
    async op(payload: RecordedOp) {
      ops.push(payload);
      if (payload.method === 'storage.createUploadSession') {
        return {
          uploadUrl: `/__pyric/storage/v0/b/${encodeURIComponent(String(payload.bucket ?? 'pyric-default'))}/o?name=${encodeURIComponent(String(payload.path ?? ''))}&upload_id=s1&upload_token=tok`,
        };
      }
      throw new Error(`Unexpected op: ${payload.method}`);
    },
    async byteRoute() {
      return { baseUrl, sessionToken: 'test-session-token' };
    },
    subscribe() {
      return () => {};
    },
  } as unknown as RemoteSandboxChannel;

  const sandbox = {
    [REMOTE_SANDBOX]: true,
    channel,
  } as unknown as RemoteSandbox;

  const app = initializeApp({
    sandbox,
    storageBucket: 'demo-project.appspot.com',
  });
  return { app, ops };
}

describe('pyric-admin remote storage createResumableUpload expectedSize', () => {
  it('forwards non-negative safe integer metadata.contentLength as expectedSize', async () => {
    const { app, ops } = makeRemoteApp();
    const [uploadUrl] = await getStorage(app)
      .bucket('demo-project.appspot.com')
      .file('uploads/item-1.bin')
      .createResumableUpload({
        metadata: {
          contentType: 'application/octet-stream',
          contentLength: 1024,
          metadata: { owner: 'u1' },
        },
        origin: 'http://localhost:5173',
      });

    expect(uploadUrl).toStartWith(
      'http://127.0.0.1:4123/__pyric/storage/v0/b/demo-project.appspot.com/o?',
    );
    expect(ops).toHaveLength(1);
    expect(ops[0]).toEqual({
      method: 'storage.createUploadSession',
      bucket: 'demo-project.appspot.com',
      defaultBucket: 'demo-project.appspot.com',
      path: 'uploads/item-1.bin',
      metadata: {
        contentType: 'application/octet-stream',
        metadata: { owner: 'u1' },
      },
      origin: 'http://localhost:5173',
      expectedSize: 1024,
      actAs: { mode: 'admin' },
    });
  });

  it('forwards contentLength: 0 as expectedSize: 0', async () => {
    const { app, ops } = makeRemoteApp();
    await getStorage(app)
      .bucket()
      .file('uploads/empty.bin')
      .createResumableUpload({
        metadata: { contentType: 'application/octet-stream', contentLength: 0 },
      });

    expect(ops).toHaveLength(1);
    expect(ops[0]?.expectedSize).toBe(0);
  });

  it('omits expectedSize when contentLength is absent or not a non-negative safe integer', async () => {
    const { app, ops } = makeRemoteApp();
    const file = getStorage(app).bucket().file('uploads/flex.bin');

    await file.createResumableUpload({ metadata: { contentType: 'image/png' } });
    await file.createResumableUpload({ metadata: { contentLength: -1 } });
    await file.createResumableUpload({ metadata: { contentLength: 12.5 } });
    await file.createResumableUpload({ metadata: { contentLength: Number.NaN } });
    await file.createResumableUpload({ metadata: { contentLength: Number.POSITIVE_INFINITY } });
    await file.createResumableUpload({ metadata: { contentLength: Number.MAX_SAFE_INTEGER + 1 } });
    await file.createResumableUpload({ metadata: { contentLength: '1024' } });
    await file.createResumableUpload();

    expect(ops).toHaveLength(8);
    for (const op of ops) {
      expect('expectedSize' in op).toBe(false);
    }
  });
});
